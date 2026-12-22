import { createHash, randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, onTestFinished, test } from "vitest";
import { deployFakes, fixtureBuild } from "./deploy-fakes";
import { actionId, artifactPath, canonicalJson, encodeReceipt, encodeRequest, type Request } from "../deploy-wire";
import { workerPins, type FleetRun } from "../fleet-record";
import { createProductionPauseBindings, pauseProof, pauseStageRequest, verifyPauseStage } from "../deploy-preflight";
import { readInputs } from "../deploy-action";

const hash = (bytes:string|Buffer) => createHash("sha256").update(bytes).digest("hex");
function fixture(change?:"nonce"|"worker"|"action"|"run"|"expired",migration?:"bound"|"substituted"|"missing") {
  const dir=mkdtempSync(join(tmpdir(),"pause-proof-")); onTestFinished(()=>rmSync(dir,{recursive:true,force:true}));
  const target=deployFakes().site.machine, id=randomUUID(), specSha=hash("spec"), worker=hash("worker"), archive=hash("archive"), release=hash("release"), now=Date.now();
  const stageAction=actionId(id,target,"stage",specSha,0);
  const stage:Request={version:1,run:id,target,action:stageAction,parent:id,ordinal:0,revision:1,intentAt:now-1000,step:"stage",verb:"stage",role:"act",nonce:randomUUID(),specSha256:specSha,workerSha256:worker,inputsSha256:null,input:{name:"spec.json",sha256:specSha,bytes:100}};
  const q:Request={...stage,action:actionId(id,target,"pause",specSha,1),step:"pause",verb:"pause",ordinal:1,revision:2,nonce:randomUUID()};
  const inner={version:1,run:change==="nonce"?randomUUID():stage.nonce,machine:target,releaseSha256:release,rosterSha256:hash("roster"),observedAt:now-1000,expiresAt:change==="expired"?now-1:now+119000,mode:"compatible",result:"pass",stageSha256:archive,launchSha256:hash("launch"),transferSha256:hash("transfer"),jobs:[]};
  const bytes=Buffer.from(canonicalJson({run:change==="run"?randomUUID():id,action:change==="action"?hash("other"):stageAction,workerSha256:change==="worker"?hash("other"):worker,proof:inner}));
  const artifact={name:"proof.json",bytes:bytes.length,sha256:hash(bytes)}, from={run:id,action:stageAction,slot:"act"};
  const facts={run:id,step:"stage",revision:1,specSha256:specSha,settingsSha256:hash("settings"),archiveSha256:archive,workerSha256:worker,launchSha256:artifact.sha256};
  const claim=Buffer.from(canonicalJson(facts)+"\n"), claimRef={name:"claim.json",bytes:claim.length,sha256:hash(claim)};
  const cut={mode:'trial',attempt:id};
  const cap=Buffer.from(canonicalJson({version:1,run:id,machine:target,cut:hash(canonicalJson(cut)),
    stage:migration==='substituted'?claimRef:artifact,release:{archiveSha256:archive,releaseSha256:release}}));
  const capability={name:'legacy-capability.json',bytes:cap.length,sha256:hash(cap)};
  const receipt=encodeReceipt({version:1,run:id,action:stageAction,role:"act",nonce:stage.nonce,machine:target,boot:"boot",workerSha256:worker,outcome:"success",effectSha256:claimRef.sha256,artifacts:[claimRef,artifact,...(migration && migration!=="missing"?[capability]:[])]});
  const base=join(dir,"evidence",stageAction,"act"); mkdirSync(base,{recursive:true,mode:0o700});
  if(migration)writeFileSync(join(base,capability.name),cap,{mode:0o600});
  writeFileSync(join(base,"_receipt"),receipt,{mode:0o600}); writeFileSync(join(base,"proof.json"),bytes,{mode:0o600}); writeFileSync(join(base,"claim.json"),claim,{mode:0o600});
  mkdirSync(join(dir,"outbox"),{mode:0o700});writeFileSync(join(dir,"outbox",`${stageAction}.json`),encodeRequest(stage),{mode:0o600});
  mkdirSync(join(dir,"inbox"),{mode:0o700});writeFileSync(join(dir,"inbox",`${stageAction}.outcome`),canonicalJson({at:now,digest:hash(receipt)}),{mode:0o600});
  const intent={target,step:"stage" as const,action:stageAction};
  const spec={version:migration?3:2,...(migration?{cut}:{}),run:id,hub:target,machines:[target],homes:[],readyAt:now-2000,drainBudgetMs:120000,archiveSha256:archive,releaseSha256:release,build:fixtureBuild,runtime:"node",schema:14,rosterSha256:hash("roster"),authoritySha256:hash("authority"),scopeSha256:hash("scope"),settings:{[target]:hash("settings")},...workerPins(id,{[target]:worker})};
  const fleet={directory:dir,spec,specSha256:specSha,revision:2,deadline:now+598000,lastAt:now,outcome:"active",sleepMs:0,unknownMs:0,
    targets:[{target,next:"pause",history:[{intent,ordinal:0,revision:1,nonce:stage.nonce,intentAt:stage.intentAt,result:{...intent,kind:"success",digest:claimRef.sha256}}]}],next:["pause"]} as unknown as FleetRun;
  return {fleet,q,ref:{artifact,from},stage,capability:{artifact:capability,from},base};
}

test("pause rechecks the original stage with a distinct readback nonce",()=>{
  const f=fixture(), site={...deployFakes().site, machine:f.q.target,runDir:join(f.fleet.directory,"site-runs")};
  const file=artifactPath(site,f.q.run,f.stage.action,"act","request.json");
  mkdirSync(join(site.runDir,f.q.run,f.stage.action,"act"),{recursive:true,mode:0o700});
  writeFileSync(file,encodeRequest(f.stage),{mode:0o600});
  expect(pauseStageRequest(site,f.q,f.ref)).toEqual({...f.stage,role:"observe",nonce:f.q.nonce});
  expect(()=>pauseStageRequest(site,{...f.q,workerSha256:hash("other")},f.ref)).toThrow();
  expect(()=>pauseStageRequest(site,{...f.q,nonce:f.stage.nonce},f.ref)).toThrow();
});

test("production pause bindings use the joined stage verifier and fail closed without inputs",async()=>{
  const f=fixture(), site={...deployFakes().site,machine:f.q.target,runDir:join(f.fleet.directory,"site-runs")};
  const bindings=createProductionPauseBindings(site,f.q,{workerSha256:f.q.workerSha256,settingsSha256:hash("settings"),authoritySha256:hash("authority"),
    releaseSha256:f.fleet.spec.releaseSha256,route:{socket:"/core.sock",coreId:"core"},async authorize(){return {ok:true};}});
  expect(bindings.readInputs).toBe(readInputs); expect(bindings.verifyStage).toBe(verifyPauseStage);
  const expected={version:1 as const,run:f.stage.nonce,machine:site.machine,releaseSha256:f.fleet.spec.releaseSha256,rosterSha256:hash("roster"),observedAt:1,expiresAt:2};
  expect(await bindings.verifyProbe("/wrong",expected,{})).toBe(false);
});

test("returns the original stage proof without changing its nonce",()=>{
  const f=fixture(); expect(pauseProof(f.fleet,f.q,f.ref)).toEqual(f.ref);
});
test.each(["nonce","worker","action","run","expired"] as const)("rejects a bound but invalid %s in the stage proof",change=>{
  const f=fixture(change); expect(()=>pauseProof(f.fleet,f.q,f.ref)).toThrow();
});

test('Ledger pause reopens the separately receipted capability bound to the exact launch proof',()=>{
  const f=fixture(undefined,'bound');
  expect(pauseProof(f.fleet,f.q,f.ref)).toEqual(f.capability);
  writeFileSync(join(f.base,f.capability.artifact.name),'{}');
  expect(()=>pauseProof(f.fleet,f.q,f.ref)).toThrow();
});
test.each(['substituted','missing'] as const)('refuses a %s migration capability',change=>{
  const f=fixture(undefined,change);
  expect(()=>pauseProof(f.fleet,f.q,f.ref)).toThrow();
});
