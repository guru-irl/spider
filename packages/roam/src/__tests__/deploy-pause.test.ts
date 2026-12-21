import { piSessionId } from "./deploy-session-fixture";
import { createHash, randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { scratchDbPath } from "@spider/db-core/testutil";
import { expect, it, onTestFinished } from "vitest";
import { deployFakes } from "./deploy-fakes";
import { admitDeploy, readAdmission, setAdmission } from "../deploy-admission";
import { endPause, readPause } from "../maintenance";
import { readSavedPause } from "../maintenance-cli";
import { actionId, canonicalJson, encodeRequest, type Job, type Request, type Session } from "../deploy-wire";
import { observePause, pauseProvider, stopProvider, resumePause, withPauseInputs, type PauseBindings } from "../deploy-pause";
import type { TurnObservation } from "../deploy-roster";

const sha = "a".repeat(64), run = "00000000-0000-4000-8000-000000000001";
function fixture() {
  const f = deployFakes(), root = mkdtempSync(join(dirname(scratchDbPath("deploy-pause")),"pause-"));
  onTestFinished(()=>rmSync(root,{recursive:true,force:true}));
  mkdirSync(join(root,"roam"),{mode:0o700});
  writeFileSync(join(root,"roam","config.json"),"{}",{mode:0o600});
  const site = {...f.site,root,runDir:join(root,"runs")};
  const q:Request & {inputsSha256:string} = {inputsSha256:sha,version:1,run,role:"act",target:site.machine,nonce:randomUUID(),parent:run,step:"pause",verb:"pause",
    action:actionId(run,site.machine,"pause",sha,1),specSha256:sha,workerSha256:sha,revision:2,ordinal:1,intentAt:1000,
    input:{name:"spec.json",sha256:sha,bytes:12}};
  const from = {run,action:q.action,slot:"act"}, dir = join(site.runDir,run,q.action,"act");
  mkdirSync(dir,{recursive:true,mode:0o700});
  function save(name:string,value:unknown) {
    const bytes = Buffer.from(canonicalJson(value));
    writeFileSync(join(dir,name),bytes,{mode:0o600,flag:"wx"});
    return {artifact:{name,bytes:bytes.length,sha256:createHash("sha256").update(bytes).digest("hex")},from};
  }
  const external=save("external.json",{strictness:"compatible"});
  const owner={pid:42,birth:"pi-birth"}, session=piSessionId();
  const writers=save("writers.json",{strictness:"compatible",sessions:[{session,terminalPid:10,terminalBirth:"shell"}]});
  const row:Session={home:{machine:site.machine,sessionId:session,epoch:null,role:"ordinary",build:"old",owner},kind:"resident",
    launcher:"herdr-shell-child",uid:10,createdAt:10,boot:f.clock.boot,core:"core",terminal:"term",cwd:"/work",file:"/log",
    provider:"p",model:"m",thinking:"low"};
  const job:Job={mode:"supervisor",label:"supervisor",definitionSha256:sha,node:"/node",path:"/bin",active:true,pid:9,birth:"prior"};
  const off:Job={...job,active:false,pid:null,birth:null,path:""};
  const child={session,kind:"child" as const,ageMs:200};
  const roster=save("roster.json",{sessions:[row],jobs:[job],busy:[child],external:external.artifact,writers:writers.artifact});
  const stageQ:Request={...q,step:"stage",verb:"stage",ordinal:0,revision:1,action:actionId(run,site.machine,"stage",sha,0),nonce:randomUUID(),inputsSha256:null};
  const stageDir=join(site.runDir,run,stageQ.action,"act"), stageFrom={run,action:stageQ.action,slot:"act"};
  mkdirSync(stageDir,{recursive:true,mode:0o700});
  writeFileSync(join(stageDir,"request.json"),encodeRequest(stageQ),{mode:0o600});
  const proof={version:1 as const,run:stageQ.nonce,machine:site.machine,releaseSha256:sha,rosterSha256:sha,observedAt:Date.now()-1000,
    expiresAt:Date.now()+300000,mode:"compatible" as const,result:"pass" as const,stageSha256:sha,launchSha256:sha,transferSha256:sha,jobs:[job]};
  const proofBytes=Buffer.from(canonicalJson({run,action:stageQ.action,workerSha256:sha,proof}));
  writeFileSync(join(stageDir,"proof.json"),proofBytes,{mode:0o600});
  const stage={artifact:{name:"proof.json",bytes:proofBytes.length,sha256:createHash("sha256").update(proofBytes).digest("hex")},from:stageFrom};
  const state={turn:"busy" as Exclude<TurnObservation["state"],"unproven">,seq:1,renew:()=>f.clock.now(),newTurns:0,reads:0,reparented:false,signals:[] as number[],locked:true,valid:true};
  const document={roster,external,writers,proof:stage,stage,pauseAction:q.action};
  q.inputsSha256=createHash("sha256").update(canonicalJson(document)).digest("hex");
  const inputs:PauseBindings={readInputs:(_site,_q,parse)=>parse(document),route:{socket:"/core",coreId:"core"},
    workerSha256:sha,settingsSha256:sha,authoritySha256:sha,releaseSha256:sha,
    authorize:async()=>({ok:true}),verifyStage:async()=>stage.artifact,verifyProbe:async()=>true,
    adapters:{now:f.clock.now,wait:async ms=>{ if(admitDeploy(root,"work")) state.newTurns++; f.clock.advance(ms); },
      readPreflight:async()=>proof,step:async (_s,_q,_i,_digest,work)=>work(),
      observeJobs:async()=>[f.manager.active?job:off],verifyDrained:async()=>f.manager.active?{ok:false,reason:"observe"}:{ok:true},
      async census(_site,_saved,_from,_at,strictness) {
        state.reads++;
        const now=f.clock.now(), ageMs=now-100;
        return {strictness,valid:state.valid,homes:[state.turn==="stopped"?{...row.home,owner:null}:row.home],writers:writers.artifact,unknown:1,
          busy:[child,...(state.turn==="busy"?[{session,kind:"turn" as const,ageMs}]:[])],
          turns:[{session,owner,boot:row.boot,state:state.turn,ageMs,seq:state.seq,renewedAt:state.renew(),since:100,observedAt:now}]};
      },
      assertQuiet:async (_site,_saved,_from,_at,strictness)=>{
        if(state.turn!=="stopped") throw Error("not-quiet");
        return {strictness,writers:writers.artifact};
      },
      process:{
        async probe(pid) {
          if(pid===10) return {kind:"live",startIdentity:"shell",pi:false};
          return state.turn==="stopped"?{kind:"absent"}:{kind:"live",startIdentity:owner.birth,pi:true};
        },
        async tree(pid) { return {groups:[],descendants:pid===10 && !state.reparented?[{pid:42,startIdentity:owner.birth,command:"pi"}]:[]}; },
        async inspect() { return !state.locked?null:{identity:{pid:42,startIdentity:owner.birth},bootId:row.boot,pendingOperationId:null,pendingFile:null,pendingCoreId:null,operationId:null}; },
        async signal(pid) { state.signals.push(pid); state.turn="stopped";state.locked=false; },
      },
      async inhibit(_site,prior,origin,_route,at,strictness) {
        f.effects.push("inhibit"); f.manager.active=false;
        const generation=(await readAdmission(root));
        if(generation.state!=="valid") throw Error("invalid");
        const journal=save("journal.json",{version:1,source:at,prior:{artifact:prior,from:origin},generation:generation.generation});
        return {strictness,check:{ok:true},journal:journal.artifact};
      },
      inhibited:async (_site,_prior,_origin,_journal,_route,_at,strictness)=>({ok:true,strictness}),
    }};
  const stop:Request={...q,action:actionId(run,site.machine,"stop",sha,2),step:"stop",verb:"stop",ordinal:2,revision:3,nonce:randomUUID()};
  mkdirSync(join(site.runDir,run,stop.action,"act"),{recursive:true,mode:0o700});
  return {...f,root,site,q,dir,inputs,document,state,job,off,stop,save,act:()=>withPauseInputs(inputs,()=>pauseProvider.act(site,q)),
    resume:()=>withPauseInputs(inputs,()=>resumePause(site,q)),observe:()=>withPauseInputs(inputs,()=>observePause(site,q))};
}

it.each(["busy","unknown"] as const)("%s past 120000 ms cancels before a stop and never replays input",async turn=>{
  const f=fixture(); f.state.turn=turn;
  await expect(f.act()).rejects.toThrow("busy");
  expect(f.clock.now()).toBe(121000);
  expect([f.effects,f.state.newTurns,f.manager.active]).toEqual([[],0,true]);
  expect(await readAdmission(f.root)).toMatchObject({state:"valid",mode:"normal"});
  expect(readPause(f.root)).toBeNull();
  expect(await readSavedPause(f.root,run)).toMatchObject({jobs:[f.job],phase:"restored"});
  const report=JSON.parse(readFileSync(join(f.dir,"busy.json"),"utf8"));
  expect(report).toMatchObject({reason:"busy",busy:[{kind:"child"},...(turn==="busy"?[{kind:"turn",ageMs:120900}]:[])]});
  await expect(f.resume()).rejects.toThrow("busy");
  expect(f.effects).toEqual([]);
});

it("reopens a closed pause without adding another budget or generation",async()=>{
  const f=fixture(), wait=f.inputs.adapters!.wait!;
  f.inputs.adapters!.wait=async()=>{f.clock.advance(119000);throw Error("interrupted");};
  await expect(f.act()).rejects.toThrow();
  const first=await f.observe();
  expect(first).toMatchObject({state:"closed",run,expiresAt:121000});
  f.inputs.adapters!.wait=wait;
  await expect(f.resume()).rejects.toThrow("busy");
  expect(f.clock.now()).toBe(121000);
  expect(await readAdmission(f.root)).toMatchObject({mode:"normal",generation:first.state!=="not-started"?first.generation:-1});
});

it("accepts a settled turn only after two renewed idle reads, preserving children",async()=>{
  const f=fixture();
  expect(await f.observe()).toMatchObject({state:"not-started"});
  f.inputs.adapters!.wait=async ms=>{f.clock.advance(ms);f.state.turn="idle";if(f.state.reads<=2) f.state.seq++;};
  const claim=await f.act();
  expect(claim.name).toBe("claim.json");
  expect(f.clock.now()).toBeGreaterThanOrEqual(7000);
  expect(f.effects).toEqual(["inhibit"]);
  const before=readdirSync(f.dir);
  expect(await f.observe()).toMatchObject({state:"drained",run,journal:{artifact:{name:"journal.json"}}});
  expect(readdirSync(f.dir)).toEqual(before);
  expect(await f.resume()).toMatchObject({name:"claim.json"});
  expect(f.effects).toEqual(["inhibit"]);
  const nonce=randomUUID();
  const observation=await withPauseInputs(f.inputs,()=>pauseProvider.observe(f.site,{...f.q,nonce,role:"observe"},nonce));
  expect(observation.digest).toBe(claim.sha256);
  expect(observation.facts.jobs).toEqual([f.off]);
});

it.each(["stale","same-renewal","sequence"])("rejects %s idle evidence",async kind=>{
  const f=fixture(); f.state.turn="idle";
  f.state.renew=()=>kind==="stale"?1000:kind==="same-renewal"?Math.min(2000,f.clock.now()):f.clock.now();
  if(kind==="sequence") f.inputs.adapters!.wait=async ms=>{f.clock.advance(ms);f.state.seq++;};
  await expect(f.act()).rejects.toThrow("busy");
  expect(f.effects).toEqual([]);
});

it.each(["proof","roster","stage","external","writers"] as const)("rejects mismatched %s before fencing",async key=>{
  const f=fixture(); f.document[key].artifact.sha256="0".repeat(64);
  await expect(f.act()).rejects.toThrow();
  expect(await readAdmission(f.root)).toMatchObject({mode:"normal",generation:0});
});

it("a stale generation cannot authorize stop",async()=>{
  const f=fixture(); f.state.turn="idle"; await f.act();
  await setAdmission(f.root,run,"services"); await setAdmission(f.root,run,"closed");
  await expect(f.observe()).rejects.toThrow();
});

it("rejects unknown input fields and a substituted worker before admission",async()=>{
  const f=fixture();
  Object.assign(f.document,{extra:true});
  await expect(f.act()).rejects.toThrow();
  Reflect.deleteProperty(f.document,"extra");
  f.inputs.workerSha256="b".repeat(64);
  await expect(f.act()).rejects.toThrow();
  expect(await readAdmission(f.root)).toMatchObject({mode:"normal",generation:0});
});

it("reconciles an interrupted manager transition without sending it twice",async()=>{
  const f=fixture(); f.state.turn="idle";
  const inhibit=f.inputs.adapters!.inhibit!;
  f.inputs.adapters!.inhibit=async(...args)=>{await inhibit(...args); throw Error("lost reply");};
  await expect(f.act()).rejects.toThrow();
  expect(await f.observe()).toMatchObject({state:"closed",journal:{artifact:{name:"journal.json"}}});
  await expect(f.resume()).resolves.toMatchObject({name:"claim.json"});
  expect(f.effects).toEqual(["inhibit"]);
});

it("holds a failed restoration rather than reporting a cancellation",async()=>{
  const f=fixture();
  f.inputs.adapters!.wait=async ms=>{ f.clock.advance(ms); f.manager.active=false; };
  await expect(f.act()).rejects.toThrow("not-drained");
  expect(await f.observe()).toMatchObject({state:"closed"});
});

it("rechecks the saved shell child and proves its exit with compatible quiet",async()=>{
  const f=fixture(); f.state.turn="idle";
  await f.act();
  const result=await withPauseInputs(f.inputs,()=>stopProvider.act(f.site,f.stop));
  expect(f.state.signals).toEqual([42]);
  const nonce=randomUUID();
  const observed=await withPauseInputs(f.inputs,()=>stopProvider.observe(f.site,{...f.stop,nonce,role:"observe"},nonce));
  expect(observed.facts).toMatchObject({quiet:true,homes:[{owner:null}]});
  expect(observed.digest).toBe(result.sha256);
});

it.each(["lock","reparented","changed selection","new turn"])("rechecks %s between intent and signal",async reason=>{
  const f=fixture(); f.state.turn="idle"; await f.act();
  f.inputs.adapters!.step=async(_site,_q,_i,_d,work)=>{
    f.effects.push("intent");
    if(reason==="lock") f.state.locked=false;
    if(reason==="reparented") f.state.reparented=true;
    if(reason==="changed selection") f.state.valid=false;
    if(reason==="new turn") f.state.seq++;
    return work();
  };
  await expect(withPauseInputs(f.inputs,()=>stopProvider.act(f.site,f.stop))).rejects.toThrow();
  expect(f.effects).toEqual(["inhibit","intent"]);
  expect(f.state.signals).toEqual([]);
});

it("finishes cancellation if interrupted between releasing the marker and opening admission",async()=>{
  const f=fixture();
  f.inputs.adapters!.endPause=async(root,id)=>{await endPause(root,id); throw Error("interrupted");};
  await expect(f.act()).rejects.toThrow();
  expect(await f.observe()).toMatchObject({state:"closed",run});
  await expect(f.resume()).rejects.toThrow("busy");
  expect(await readAdmission(f.root)).toMatchObject({mode:"normal"});
  expect(await f.observe()).toMatchObject({state:"cancelled",reason:"busy"});
  expect(f.effects).toEqual([]);
});

it("does not replay inhibition if it was verified before a crash",async()=>{
  const f=fixture(); f.state.turn="idle";
  f.inputs.adapters!.inhibited=async(_site,prior,_origin,journal)=>{
    const state=await readAdmission(f.root);
    if(!journal || state.state!=="valid") throw Error("invalid");
    f.save("inhibited.json",{version:1,strictness:"compatible",run,generation:state.generation,prior:prior.sha256,warnings:[]});
    throw Error("interrupted");
  };
  await expect(f.act()).rejects.toThrow();
  await expect(f.resume()).resolves.toMatchObject({name:"claim.json"});
  expect(f.effects).toEqual(["inhibit"]);
});

it("rejects a frozen renewal after an earlier drained permit",async()=>{
  const f=fixture(); f.state.turn="idle";
  await f.act();
  const stale=f.clock.now(); f.state.renew=()=>stale; f.clock.advance(120000);
  await expect(withPauseInputs(f.inputs,()=>stopProvider.act(f.site,f.stop))).rejects.toThrow("busy");
  expect(f.state.signals).toEqual([]);
});

it("does not signal if terminal recovery was rearmed after pause",async()=>{
  const f=fixture(); f.state.turn="idle";
  await f.act();
  f.inputs.adapters!.inhibited=async()=>({ok:false,reason:"rearmed",strictness:"compatible"});
  await expect(withPauseInputs(f.inputs,()=>stopProvider.act(f.site,f.stop))).rejects.toThrow();
  expect(f.state.signals).toEqual([]);
});

it("stops reading a stale or replayed pause permit when its journal changes",async()=>{
  const f=fixture(); f.state.turn="idle"; await f.act();
  const path=join(f.dir,"journal.json"), prior=JSON.parse(readFileSync(path,"utf8"));
  const altered=join(f.dir,"journal-changed.json");
  writeFileSync(altered,canonicalJson({...prior,generation:prior.generation+1}),{mode:0o600,flag:"wx"});
  renameSync(altered,path);
  await expect(f.observe()).rejects.toThrow();
  await expect(withPauseInputs(f.inputs,()=>stopProvider.act(f.site,f.stop))).rejects.toThrow();
  expect(f.state.signals).toEqual([]);
});

it.each(["approval","loader","preflight"])("does not close the fence on a mismatched %s",async kind=>{
  const f=fixture();
  if(kind==="approval") f.inputs.authorize=async()=>({ok:false,reason:"not-authorized"});
  if(kind==="loader") f.inputs.verifyStage=async()=>({...f.document.stage.artifact,sha256:"0".repeat(64)});
  if(kind==="preflight") f.inputs.adapters!.readPreflight=async()=>{throw Error("expired");};
  await expect(f.act()).rejects.toThrow();
  expect(await readAdmission(f.root)).toMatchObject({mode:"normal",generation:0});
  expect(f.effects).toEqual([]);
});

it("independent stop readback refuses a lock that returned after exit",async()=>{
  const f=fixture(); f.state.turn="idle"; await f.act();
  await withPauseInputs(f.inputs,()=>stopProvider.act(f.site,f.stop));
  f.state.locked=true;
  const nonce=randomUUID();
  await expect(withPauseInputs(f.inputs,()=>stopProvider.observe(f.site,{...f.stop,role:"observe",nonce},nonce))).rejects.toThrow();
  expect(f.state.signals).toEqual([42]);
});

it("rejects a substituted saved pause for the same machine and jobs",async()=>{
  const f=fixture(); f.state.turn="idle"; await f.act();
  const snapshot=join(f.root,"roam",`maintenance-snapshot-${run}.json`), old=JSON.parse(readFileSync(snapshot,"utf8"));
  old.state.record.releaseSha256="b".repeat(64);
  writeFileSync(`${snapshot}.next`,canonicalJson(old),{flag:"wx",mode:0o600});
  renameSync(`${snapshot}.next`,snapshot);
  await expect(f.observe()).rejects.toThrow();
});
