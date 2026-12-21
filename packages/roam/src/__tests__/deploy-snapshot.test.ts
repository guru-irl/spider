import * as ownerEnv from "../deploy-owner";
import { stageSite } from "../deploy-hub-stage";
import { createHash } from "node:crypto";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync, readFileSync, existsSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { expect, test, vi, type TestContext } from "vitest";
import * as identity from "../local-identity";
import * as launchd from "../launchd";
import * as manager from "../maintenance-jobs";
import * as policy from "../relocate/move-policy";
import * as owners from "../deploy-processes";
import * as registry from "@spider/herdr/sessions/registry";
import * as locks from "@spider/herdr/sessions/id-lock";
import * as presence from "@spider/herdr/sessions/presence";
import * as hc from "@spider/herdr/client/hc";
import * as config from "../host-config";
import * as processIdentity from "../../../subagents/src/process-identity";
import { fixtureBuild } from "./deploy-fakes";
import { sessionDigest } from "../deploy-preflight";
import { validMigrationSpec, type MigrationSpec } from "../fleet-migration";
import * as compose from "../deploy-compose";
import * as stageModule from "../deploy-stage";
import * as snapshot from "../deploy-snapshot";
import * as enrollmentFacts from "../deploy-snapshot-facts";
import * as job from "../deploy-job";
import { snapshotInputs, snapshotSite } from "../deploy-route";
import { workerPins } from "../fleet-record";
import { snapshotArgv, canonicalJson, parseReceipt, strictFleetJson, type Site, type Stage } from "../deploy-wire";

const run="00000000-0000-4000-8000-000000000001", hub="00000000-0000-4000-8000-000000000002";
const sha="a".repeat(64), worker="b".repeat(64), slot=`observe-${"a".repeat(32)}`;
const digest=(value:unknown)=>createHash("sha256").update(canonicalJson(value)).digest("hex");
const ref={artifact:{name:"snapshot.json",bytes:50,sha256:sha},from:{run,action:"snapshot",slot}};

test("v3 snapshot refs round trip with complete coverage and exact origins",()=>{
  const spec={version:3,run,machines:[hub],snapshots:{[hub]:ref}};
  const parse=(bytes:Buffer)=>{
    const value=strictFleetJson(bytes) as typeof spec;
    if (!snapshot.validSnapshots(value.snapshots,value.run,value.machines)) throw Error("snapshot-invalid");
    return value;
  };
  expect(parse(Buffer.from(canonicalJson(spec)))).toEqual(spec);
  expect(snapshot.parseSnapshots(snapshot.encodeSnapshots(spec.snapshots,run,[hub]),run,[hub])).toEqual(spec.snapshots);
  for (const invalid of [undefined,{}, {...spec.snapshots,[run]:ref},
    ...[{action:sha},{run:hub},{slot:"act"},{extra:true}].map(change=>({[hub]:{...ref,from:{...ref.from,...change}}})),
    {[hub]:{...ref,artifact:{...ref.artifact,bytes:1048577}}}]) {
    expect(snapshot.validSnapshots(invalid,run,[hub])).toBe(false);
  }
});

test("measures a newly enrolled site before its first admission run",async({onTestFinished})=>{
  vi.spyOn(ownerEnv,"deployEnv").mockReturnValue({PATH:dirname(process.execPath)});
  const root=mkdtempSync(join(tmpdir(),"snap-first-"));
  onTestFinished(()=>{vi.restoreAllMocks();rmSync(root,{recursive:true,force:true});});
  mkdirSync(join(root,"roam"),{mode:0o700});
  writeFileSync(join(root,"roam/config.json"),"{}",{mode:0o600});
  vi.spyOn(identity,"readLocalRoamIdentity").mockReturnValue({machineId:hub,role:"hub",enabled:true} as ReturnType<typeof identity.readLocalRoamIdentity>);
  const site:Site={root,runDir:join(root,"runs"),machine:hub,role:"hub",agentDir:join(root,"agent")};
  await expect(snapshot.measureSite(site,process.execPath,1)).resolves.toMatchObject({priorGeneration:0});
});
function fixture({onTestFinished}:TestContext,fixedProbes=false) {
  const root=mkdtempSync(join(tmpdir(),"snap-")), runDir=join(root,"roam/deploy/runs"), dir=join(runDir,run);
  onTestFinished(()=>{vi.restoreAllMocks();rmSync(root,{recursive:true,force:true});});
  if (fixedProbes) {
    vi.spyOn(locks,"localBootId").mockResolvedValue("fixture-boot");
    vi.spyOn(snapshot,"snapshotBirth").mockReturnValue("fixture-birth");
    vi.spyOn(processIdentity,"processStartTime").mockReturnValue("fixture-birth");
  }
  mkdirSync(dir,{recursive:true,mode:0o700});
  const site:Site={root,runDir,machine:hub,role:"hub",agentDir:join(root,"agent")};
  const pins=workerPins(run,{[hub]:worker});
  const stage:Stage={archiveSha256:sha,workerSha256:worker,node:{path:process.execPath,sha256:sha},
    manifest:{artifact:{name:"tree.json",bytes:100,sha256:worker},from:pins.bootstrap[hub]}};
  const approval={attempt:run,hub,controller:hub,archiveSha256:sha,platformsSha256:sha};
  const reserves={[hub]:10};
  const cut={attempt:run,mode:'trial',policy:digest(reserves),approval:digest(approval),window:{start:0,end:Number.MAX_SAFE_INTEGER}};
  const retained={cut,context:{router:run},archive:sha,scope:{cohort:[{id:hub,core:"local"}]}};
  const doc={approval,cut};
  const save=(name:string,value:unknown)=>writeFileSync(join(dir,name),canonicalJson(value),{mode:0o600});
  mkdirSync(join(root,'roam/deploy/cut-inputs'),{mode:0o700});
  save(`../../cut-inputs/${cut.policy}.json`,reserves);
  save("cut.json",doc);save("cut-pin.json",{pin:{attempt:run,sha256:digest(doc),bytes:canonicalJson(doc).length},cut});
  const used=join(root,"roam/deploy/approval-attempts");mkdirSync(used,{mode:0o700});
  writeFileSync(join(used,`${run}.json`),canonicalJson({version:1,attempt:run,archiveSha256:sha}),{mode:0o600});
  const member={ctx:{site,stage},route:null,core:"local",peer:null};
  const owner={approval,retained,pins,release:{archiveSha256:sha,pi:'1.0.0'},platforms:new Map([[hub,'platform']]),sites:new Map([[hub,member]])} as unknown as compose.OwnerDeployment;
  vi.spyOn(compose,'openDeployment').mockResolvedValue(owner);
  const extract=vi.spyOn(stageModule,'extractStage').mockResolvedValue({packageDir:join(root,'roam/deploy/staged',sha,'package'),
    manifest:stage.manifest.artifact,nodeArtifact:{name:'node.json',bytes:50,sha256:sha},worker:stage,transferMs:0,preparationMs:5});
  const measures={priorGeneration:0,freeBytes:1000,safetyBytes:10,detachedPath:dirname(process.execPath)};
  vi.spyOn(snapshot,'measureSite').mockResolvedValue(measures);
  vi.spyOn(stageModule,"verifyLocalStage").mockResolvedValue({ok:true});
  const facts={...measures,sessions:[],homes:[],rosterSha256:digest([]),settingsSha256:sha,policySha256:sha,loader:"/loader",loaderSha256:sha,
    activeCli:"/fixture/pkg/dist/roam/cli.mjs",activeSha256:sha,activeBuild:fixtureBuild.join("\n"),jobs:[{
      mode:"hub-v0" as const,label:"com.spider.roam.hub-v0",definitionSha256:sha,node:"/fixture/node",path:"/bin",active:true as const,pid:12,birth:"linux:123"}],configSha256:sha};
  const enrollment:enrollmentFacts.EnrollmentFacts={
    managers:{route:{coreId:"local",socket:"/fixture/core.sock"},owner:{label:`com.spider.deploy.${run}`,pid:12,birth:"linux:123"},
      expected:[{channel:"retry",label:"fixture.service",definition:sha,owned:true}]},
    roots:{roots:["/fixture"],formerWriters:[{path:"/fixture/repo/store.db",scope:"repo"}],transcriptRoots:["/fixture/sessions"],state:["/fixture/state"]},
    installed:{packageDir:"/fixture/pkg",treeSha256:sha,archiveSha256:sha,bundleSha256:sha,publishedSha256:sha,
      handler:{node:"/fixture/node",entry:"/fixture/handler",nodeSha256:sha,entrySha256:sha}},
    readiness:{fixture:"/fixture/inspection.json",sha256:sha,inspection:sha,candidate:"/fixture/candidate",newShim:"/fixture/shim",newShimSha256:sha},
    shim:{mode:"active",path:"/loader",dev:"1",ino:"2",fileMode:0o600,sha256:sha},
  };
  const capture=vi.spyOn(snapshot,"captureSnapshot").mockResolvedValue(facts);
  const collect=vi.spyOn(enrollmentFacts,"collectSnapshotFacts").mockReturnValue(enrollment);
  let code=-1, output="", args:readonly string[]=[];
  const invoke=(stdin:Buffer)=>job.runDeployJob(site,args,stdin,{out:text=>{output=text;},err:()=>{}});
  const launch=vi.spyOn(job,"launchLocalSnapshot").mockImplementation(async (_site,q)=>{
    args=snapshotArgv(_site.root,q).slice(4);
    code=await invoke(Buffer.alloc(0));
    const hash=createHash("sha256").update(output).digest("hex");
    save(join(q.action,args[11],"exit.json"),{pid:process.pid,exit:code,digest:hash});
  });
  const stageJob=(mode:'start'|'settle')=>stageSite(root,owner,hub,mode);
  return {site,dir,stage,stageJob,extract,launch,capture,collect,facts,expected:{...facts,...enrollment},cut,save,invoke,code:()=>code,output:()=>output,
    snapshot:()=>snapshotSite(root,run,hub,'start'),
    start:async()=>{await stageJob('start');return snapshotSite(root,run,hub,'start');},settle:()=>snapshotSite(root,run,hub,"settle")};
}

test("the staged worker snapshots before a spec with fixed argv and an A08 receipt",async ctx=>{
  const f=fixture(ctx), result=await f.start();
  expect(f.code()).toBe(0);
  const receipt=parseReceipt(Buffer.from(f.output()));
  expect(receipt).toMatchObject({role:"observe",machine:hub,run,outcome:"success",workerSha256:worker,artifacts:[result.artifact]});
  expect(result.from).toEqual({run,action:"snapshot",slot:`observe-${receipt.nonce.replaceAll("-","")}`});
  expect(snapshotArgv(f.site.root,f.launch.mock.calls[0][1])).toEqual([process.execPath,join(f.site.root,"roam/deploy/staged",sha,"package/dist/roam/cli.mjs"),"roam","deploy-job",
    "--role","observe","--run",run,"--action",receipt.action,"--root",f.site.root,"--request",expect.stringMatching(/^[a-f0-9]{64}$/),"--slot",result.from.slot]);
  expect(existsSync(join(f.dir,"spec.json"))).toBe(false);
  expect(await f.invoke(Buffer.from("x"))).toBe(12);
  expect(await f.invoke(Buffer.alloc(0))).not.toBe(0);
  expect(f.capture).toHaveBeenCalledTimes(1);
  const bytes=readFileSync(join(f.dir,receipt.action,result.from.slot,"snapshot.json"));
  expect(strictFleetJson(bytes)).toMatchObject({facts:f.expected});
  const inputs=await snapshotInputs(f.site.root,run);
  expect(inputs.snapshots).toEqual({[hub]:result});
  expect(inputs.facts[hub]).toEqual(f.expected);
  expect(f.launch).toHaveBeenCalledTimes(1);
  const cutSha=createHash("sha256").update(readFileSync(join(f.dir,"cut.json"))).digest("hex");
  expect(snapshot.readSiteSnapshot(f.site,result,cutSha,worker)).toEqual(f.expected);
  expect(()=>snapshot.readSiteSnapshot(f.site,result,sha,worker)).toThrow();
  f.save(join(receipt.action,result.from.slot,"exit.json"),{pid:process.pid,exit:11,digest:sha});
  await expect(f.settle()).rejects.toThrow();
});

test("snapshot receipts require complete, well-formed enrollment facts",async ctx=>{
  const f=fixture(ctx,true), result=await f.start();
  const q=f.launch.mock.calls[0][1], receipt=parseReceipt(Buffer.from(f.output()));
  const original=strictFleetJson(readFileSync(join(f.dir,q.action,result.from.slot,"snapshot.json"))) as {request:typeof q;boot:string;facts:Record<string,unknown>};
  const enrollment={
    managers:{route:{coreId:"local",socket:"/fixture/core.sock"},owner:{label:`com.spider.deploy.${run}`,pid:12,birth:"linux:123"},
      expected:[{channel:"retry",label:"fixture.service",definition:sha,owned:true}]},
    roots:{roots:["/fixture"],formerWriters:[{path:"/fixture/repo/store.db",scope:"repo"}],transcriptRoots:["/fixture/sessions"],state:["/fixture/state"]},
    installed:{packageDir:"/fixture/pkg",treeSha256:sha,archiveSha256:sha,bundleSha256:sha,publishedSha256:sha,
      handler:{node:"/fixture/node",entry:"/fixture/handler",nodeSha256:sha,entrySha256:sha}},
    readiness:{fixture:"/fixture/inspection.json",sha256:sha,inspection:sha,candidate:"/fixture/candidate",newShim:"/fixture/shim",newShimSha256:sha},
    shim:{mode:"active",path:"/loader",dev:"1",ino:"2",fileMode:0o600,sha256:sha},
  };
  const doc={...original,facts:{...original.facts,...enrollment}};
  const verify=(value:unknown)=>{
    const bytes=Buffer.from(canonicalJson(value)),sha256=createHash("sha256").update(bytes).digest("hex");
    return snapshot.verifySnapshotBytes(q,{...receipt,effectSha256:sha256,artifacts:[{name:"snapshot.json",bytes:bytes.length,sha256}]},bytes);
  };
  expect(verify(doc)).toMatchObject(enrollment);
  const shared=[{path:"/fixture/repo/store.db",scope:"repo",project:"/fixture/a"},{path:"/fixture/repo/store.db",scope:"repo",project:"/fixture/b"}];
  expect(verify({...doc,facts:{...doc.facts,roots:{...enrollment.roots,formerWriters:shared}}})).toMatchObject({roots:{formerWriters:shared}});
  expect(verify({...doc,facts:{...doc.facts,shim:{...enrollment.shim,mode:"inert"}}})).toMatchObject({shim:{mode:"inert"}});
  for(const key of Object.keys(enrollment)) {
    const facts={...doc.facts};delete facts[key as keyof typeof enrollment];
    expect(()=>verify({...doc,facts}),key).toThrow();
    expect(()=>verify({...doc,facts:{...doc.facts,[key]:null}}),key).toThrow();
  }
  const withoutPublication=Object.fromEntries(Object.entries(enrollment.installed).filter(([key])=>key!=="publishedSha256"));
  for(const change of [
    {managers:{...enrollment.managers,route:{...enrollment.managers.route,coreId:"wrong"}}},
    {managers:{...enrollment.managers,owner:{...enrollment.managers.owner,label:"other"}}},
    {managers:{...enrollment.managers,expected:[{...enrollment.managers.expected[0],label:"fixture*"}]}},
    {managers:{...enrollment.managers,expected:[enrollment.managers.expected[0],enrollment.managers.expected[0]]}},
    {jobs:[]},
    {jobs:[{mode:"hub-v0",label:"com.spider.roam.hub*",definitionSha256:sha,node:"/fixture/node",path:"/bin",active:true,pid:12,birth:"linux:123"}]},
    {roots:{...enrollment.roots,roots:["/fixture/../other"]}},
    {roots:{...enrollment.roots,state:["/other/state"]}},
    {installed:{...enrollment.installed,treeSha256:"not-a-digest"}},
    {installed:withoutPublication},
    {installed:{...enrollment.installed,handler:{...enrollment.installed.handler,node:"relative"}}},
    {readiness:{...enrollment.readiness,inspection:"not-a-digest"}},
    {readiness:{...enrollment.readiness,extra:true}},
    {shim:{...enrollment.shim,mode:"unknown"}},
    {shim:{...enrollment.shim,fileMode:0o622}},
    {shim:{...enrollment.shim,sha256:worker}},
  ]) expect(()=>verify({...doc,facts:{...doc.facts,...change}})).toThrow();
  const originalBytes=Buffer.from(canonicalJson(doc));
  expect(snapshot.verifySnapshotBytes(q,receipt,originalBytes)).toMatchObject(enrollment);
  expect(()=>snapshot.verifySnapshotBytes(q,{...receipt,nonce:hub},originalBytes)).toThrow("snapshot-conflict");
  expect(()=>snapshot.verifySnapshotBytes(q,{...receipt,effectSha256:worker},originalBytes)).toThrow("snapshot-conflict");
  const bytes=Buffer.from(canonicalJson({...doc,facts:{...doc.facts,readiness:{...enrollment.readiness,inspection:worker}}}));
  expect(()=>snapshot.verifySnapshotBytes(q,receipt,bytes)).toThrow("snapshot-conflict");
});

test("shim collection pins file identity without inventing its state",({onTestFinished})=>{
  const root=mkdtempSync(join(tmpdir(),"snap-shim-")),agentDir=join(root,"agent"),loader=join(agentDir,"extensions/spider.ts");
  onTestFinished(()=>rmSync(root,{recursive:true,force:true}));
  mkdirSync(dirname(loader),{recursive:true,mode:0o700});
  writeFileSync(loader,"synthetic shim",{mode:0o600});
  const info=statSync(loader,{bigint:true}),sha256=createHash("sha256").update("synthetic shim").digest("hex");
  const site:Site={root,agentDir,runDir:join(root,"roam/deploy/runs"),machine:hub,role:"hub"};
  expect(enrollmentFacts.collectSnapshotFacts(site,{loader,loaderSha256:sha256})).toEqual({shim:{
    path:loader,dev:String(info.dev),ino:String(info.ino),fileMode:0o600,sha256,
  }});
  expect(()=>enrollmentFacts.collectSnapshotFacts(site,{loader,loaderSha256:sha})).toThrow("snapshot-shim");
});

test("a snapshot with unavailable enrollment facts never publishes success",async ctx=>{
  const f=fixture(ctx,true);
  f.collect.mockReturnValue({shim:{path:"/loader",dev:"1",ino:"2",fileMode:0o600,sha256:sha}});
  await expect(f.start()).rejects.toThrow();
  expect(f.code()).toBe(11);
  expect(parseReceipt(Buffer.from(f.output()))).toMatchObject({outcome:"unknown",artifacts:[]});
});

async function identityProbeHolds(ctx:TestContext,kind:"boot"|"birth") {
  const f=fixture(ctx,true);
  if (kind==="boot") vi.mocked(locks.localBootId).mockRejectedValueOnce(Error("boot-id-unavailable"));
  else vi.mocked(snapshot.snapshotBirth).mockImplementationOnce(()=>{throw Error("owner-unavailable");});
  await expect(f.start()).rejects.toThrow();
  expect(f.code()).toBe(12);
  const q=f.launch.mock.calls[0][1],slot=`observe-${q.nonce.replaceAll("-","")}`;
  expect(existsSync(join(f.dir,q.action,slot,"snapshot.json"))).toBe(false);
  expect(existsSync(join(f.dir,q.action,slot,"receipt.json"))).toBe(false);
}
test("snapshot holds when the boot probe fails",ctx=>identityProbeHolds(ctx,"boot"));
test("snapshot holds when the birth probe fails",ctx=>identityProbeHolds(ctx,"birth"));

test("a changed consumption marker closes the gate even after the owner has opened",async ctx=>{
  const f=fixture(ctx);
  f.save(`../../approval-attempts/${run}.json`,{version:1,attempt:run,archiveSha256:worker});
  await expect(f.start()).rejects.toThrow();expect(f.launch).not.toHaveBeenCalled();
});

test("a second snapshot cannot mint another nonce",async ctx=>{
  const f=fixture(ctx);await f.start();await expect(f.snapshot()).rejects.toThrow();expect(f.launch).toHaveBeenCalledTimes(1);
});

test("a pinned spec closes dispatch",async ctx=>{
  const f=fixture(ctx);f.save("spec.json",{});await expect(f.start()).rejects.toThrow("spec-changed");expect(f.launch).not.toHaveBeenCalled();
});

test("a worker outside the approved platform pins is refused",async ctx=>{
  const f=fixture(ctx);f.stage.workerSha256=sha;f.stage.manifest.artifact.sha256=sha;
  await expect(f.snapshot()).rejects.toThrow("snapshot-authority");expect(f.launch).not.toHaveBeenCalled();
});

test("an unverified stage cannot run even if its declared pins match",async ctx=>{
  const f=fixture(ctx);
  vi.mocked(stageModule.verifyLocalStage).mockResolvedValue({ok:false,reason:"stage-unverified"});
  await expect(f.start()).rejects.toThrow();
  await expect(f.settle()).rejects.toThrow();
  expect(f.launch).not.toHaveBeenCalled();
});

test("over one MiB holds without publishing a successful receipt",async ctx=>{
  const f=fixture(ctx);f.facts.activeBuild="a".repeat(1048576);
  await expect(f.start()).rejects.toThrow();expect(f.code()).toBe(11);
  expect(parseReceipt(Buffer.from(f.output()))).toMatchObject({outcome:"unknown",artifacts:[]});
  await expect(f.settle()).rejects.toThrow();expect(f.launch).toHaveBeenCalledTimes(1);
});

test("a crash after dispatch settles the original receipt without resending",async ctx=>{
  const f=fixture(ctx), launch=f.launch.getMockImplementation()!;
  f.launch.mockImplementationOnce(async (...args)=>{await launch(...args);throw Error("interrupted");});
  await expect(f.start()).rejects.toThrow();
  const receipt=parseReceipt(Buffer.from(f.output()));
  const result=await f.settle();expect(result.artifact).toEqual(receipt.artifacts[0]);
  expect(await f.settle()).toEqual(result);expect(f.launch).toHaveBeenCalledTimes(1);
  f.save(join(receipt.action,result.from.slot,"snapshot.json"),{});
  await expect(f.settle()).rejects.toThrow();expect(f.launch).toHaveBeenCalledTimes(1);
});

test("v3 creation requires every approved site, while the existing header stays strict",()=>{
  const machines=Array.from({length:8},(_,i)=>`00000000-0000-4000-8000-00000000000${i+2}`);
  const rows=Object.fromEntries(machines.map(m=>[m,sha]));
  const spec:MigrationSpec={version:3,run,hub,archiveSha256:sha,releaseSha256:sha,build:fixtureBuild,readyAt:1,schema:15,runtime:"node",
    machines,homes:[],settings:rows,...workerPins(run,rows),drainBudgetMs:120000,scopeSha256:sha,authoritySha256:sha,rosterSha256:sha,
    cut:{id:"ledger-v15",mode:"trial",attempt:run,approval:sha,scope:sha,release:sha,old:rows,helper:sha,policy:sha,
      window:{start:1,end:Number.MAX_SAFE_INTEGER},environment:"isolated"},cutPin:{attempt:run,sha256:sha,bytes:90},generations:Object.fromEntries(machines.map(m=>[m,2]))};
  const refs=Object.fromEntries(machines.map(m=>[m,{...ref,from:{...ref.from,slot:`observe-${m.replaceAll("-","")}`}}]));
  const parse=(bytes:Buffer)=>{
    const {snapshots,...header}=strictFleetJson(bytes) as MigrationSpec & {snapshots:unknown};
    if (!validMigrationSpec(header)) throw Error("record-invalid");
    return snapshot.withSnapshots(header,snapshots);
  };
  expect(validMigrationSpec({...spec,snapshots:refs})).toBe(true);
  expect(validMigrationSpec({...spec,snapshots:{[hub]:ref}})).toBe(false);
  expect(parse(Buffer.from(canonicalJson({...spec,snapshots:refs})))).toEqual({...spec,snapshots:refs});
  expect(()=>parse(Buffer.from(canonicalJson(spec)))).toThrow("snapshot-invalid");
  expect(()=>snapshot.withSnapshots(spec,{[hub]:ref})).toThrow("snapshot-invalid");
  expect(()=>snapshot.withSnapshots(spec,{...refs,[run]:ref})).toThrow("snapshot-invalid");
});

test("the reader pins the same session digest as preflight, including the launcher and live selection",async({onTestFinished})=>{
  const root=mkdtempSync(join(tmpdir(),"snap-read-"));
  onTestFinished(()=>{vi.restoreAllMocks();rmSync(root,{recursive:true,force:true});});
  const site:Site={root,runDir:join(root,"roam/deploy/runs"),machine:hub,role:"hub",agentDir:join(root,"agent")};
  const write=(file:string,bytes:string,mode=0o644)=>{
    mkdirSync(join(file,".."),{recursive:true,mode:0o700});writeFileSync(file,bytes,{mode});
  };
  const bundle=join(root,"pkg/dist/extension.js"),file=join(root,"session.jsonl"),loader=join(site.agentDir,"extensions/spider.ts");
  write(bundle,fixtureBuild.map(line=>`// ${line}`).join("\n"));write(`${bundle}.ready`,fixtureBuild[0]);
  write(join(root,"pkg/dist/roam/cli.mjs"),"cli");write(loader,`// spider STABLE shim, generated from scripts/extension-shim.mjs.\n  const bundle = ${JSON.stringify(bundle)};`);
  write(join(site.agentDir,"settings.json"),"{}",0o600);
  write(file,[{type:"session",id:hub,cwd:root,version:3},{id:"1",parentId:null,type:"model_change",provider:"test",modelId:"small"},
    {id:"2",parentId:"1",type:"thinking_level_change",thinkingLevel:"low"}].map(row=>canonicalJson({...row,timestamp:"2026-01-01T00:00:00.000Z"})).join("\n")+"\n",0o600);
  const pid=process.pid,birth=snapshot.snapshotBirth(pid),boot="boot",core="local",address="terminal",selection={provider:"test",model:"small",thinking:"low" as const};
  const home={machine:hub,role:"ordinary" as const,sessionId:hub,epoch:null,owner:{pid,birth},build:"fixture"};
  const terminal={coreId:core,address,terminalId:"pane",sessionNamespace:"fixture",socket:join(root,"s")};
  vi.spyOn(identity,"readLocalRoamIdentity").mockReturnValue({machineId:hub,role:"hub",enabled:true} as ReturnType<typeof identity.readLocalRoamIdentity>);
  vi.spyOn(config,"loadHerdrConfig").mockReturnValue({core:{binary:"/hc"}} as ReturnType<typeof config.loadHerdrConfig>);
  vi.spyOn(policy,"readMovePolicy").mockReturnValue({sha256:sha} as ReturnType<typeof policy.readMovePolicy>);
  vi.spyOn(manager,"observeJobs").mockResolvedValue([{mode:"hub",label:"hub",node:"/node",path:"/bin",active:true,pid,birth,definitionSha256:sha}]);
  vi.spyOn(owners,"readObservedHome").mockResolvedValue(home);
  vi.spyOn(locks,"listIdLockOwners").mockResolvedValue([{sessionId:hub,identity:{pid,startIdentity:birth},bootId:boot}]);
  vi.spyOn(locks,"inspectIdLock").mockResolvedValue({identity:{pid,startIdentity:birth},bootId:boot,pendingOperationId:null} as locks.IdLockObservation);
  vi.spyOn(presence,"createProcessPresence").mockReturnValue({async list(){return [{sessionId:hub,pid,startIdentity:birth,hcAddress:address,mode:"tui",extensionArguments:[],kind:"top-level",sessionFile:file,build:{dirty:false},selection}];}} as unknown as presence.ProcessPresenceStore);
  vi.spyOn(registry,"createTerminalRegistry").mockReturnValue({async list(){return [{owner:{terminal,cwd:root,sessionId:hub,sessionFile:file},environment:{agentDirectory:site.agentDir}}];}} as unknown as ReturnType<typeof registry.createTerminalRegistry>);
  vi.spyOn(hc,"observeCoreIdentity").mockResolvedValue(terminal as unknown as Awaited<ReturnType<typeof hc.observeCoreIdentity>>);
  vi.spyOn(hc,"invokeCli").mockResolvedValue({address,state:"live",pid,created_ms:12,identity:"terminal"});
  const signals=vi.spyOn(process,"kill").mockImplementation(()=>{throw Error("unexpected signal");});
  const facts=await snapshot.captureSnapshot(site,{core,controller:hub},boot);
  const session={home:{...home,role:"controller" as const},kind:"resident" as const,launcher:"herdr-pane" as const,uid:process.getuid!(),createdAt:12,boot,core,terminal:"pane",cwd:root,file,...selection};
  expect(facts).toMatchObject({homes:[session.home],rosterSha256:sessionDigest([session]),settingsSha256:digest({}),policySha256:sha,loader,activeBuild:fixtureBuild.join("\n"),jobs:[{path:"/bin"}]});
  const text="<key>PATH</key><string>/bin:/usr/bin</string>";
  vi.spyOn(manager,"createDeployManagerPorts").mockReturnValue({directory:root} as ReturnType<typeof manager.createDeployManagerPorts>);
  vi.spyOn(launchd,"legacyHubServiceDefinition").mockReturnValue({text} as ReturnType<typeof launchd.legacyHubServiceDefinition>);
  vi.mocked(manager.observeJobs).mockResolvedValue([{mode:"hub",label:"legacy",node:"/node",path:"",active:false,pid:null,birth:null,
    definitionSha256:createHash("sha256").update(text).digest("hex")}]);
  expect((await snapshot.captureSnapshot(site,{core,controller:hub},boot)).jobs[0].path).toBe("/bin:/usr/bin");
  write(loader,`// unverified\n  const bundle = ${JSON.stringify(bundle)};`);
  await expect(snapshot.captureSnapshot(site,{core,controller:hub},boot)).rejects.toThrow("snapshot-loader");
  expect(signals).not.toHaveBeenCalled();
});


test('only the first stage dispatch can extract and the spec closes dispatch',async ctx=>{
  const f=fixture(ctx);
  await expect(f.snapshot()).rejects.toThrow();
  const first=await f.stageJob('start');
  await expect(f.stageJob('start')).rejects.toThrow('stage-already-started');
  await expect(f.stageJob('settle')).resolves.toEqual(first);
  f.save('spec.json',{});
  await expect(f.stageJob('start')).rejects.toThrow('spec-changed');
  expect(f.extract).toHaveBeenCalledTimes(1);
});

test('a crash during extraction leaves a pending intent and never resends',async ctx=>{
  const f=fixture(ctx);
  f.extract.mockRejectedValueOnce(Error('crash'));
  await expect(f.stageJob('start')).rejects.toThrow('unavailable');
  await expect(f.stageJob('settle')).rejects.toThrow('stage-pending');
  await expect(f.stageJob('start')).rejects.toThrow('stage-already-started');
  await expect(f.snapshot()).rejects.toThrow('stage-pending');
  expect(f.extract).toHaveBeenCalledTimes(1);
});

test('a lost stage verification settles from evidence and a forged receipt prevents snapshot',async ctx=>{
  const f=fixture(ctx);
  vi.mocked(stageModule.verifyLocalStage).mockRejectedValueOnce(Error('crash'));
  await expect(f.stageJob('start')).rejects.toThrow('crash');
  const {ref}=await f.stageJob('settle');
  f.save(join('stage',ref.from.slot,'receipt.json'),{outcome:'success'});
  await expect(f.snapshot()).rejects.toThrow('stage-receipt');
  expect(f.extract).toHaveBeenCalledTimes(1);
  expect(f.launch).not.toHaveBeenCalled();
});
