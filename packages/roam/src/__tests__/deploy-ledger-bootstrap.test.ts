import {helperPins} from './deploy-helper-fixture';
import { createHash } from "node:crypto";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { runInNewContext } from "node:vm";
import { expect, it, onTestFinished } from "vitest";
import { deployFakes } from "./deploy-fakes";
import { nativeInput } from "../../../db-core/src/__tests__/fixtures/upgrade-plan";
import { canonicalScopedJson } from "@spider/db-core/roam/scoped-prefix";
import { collectToFile } from "../ledger-upgrade-inventory";
import { main as roamMain } from "../cli";
import { captureLegacyShim, installLegacyFence, observeLegacyFence, recoverLegacyShim, reconcileHeldShim, saveLegacyFence } from "../deploy-legacy-shim";
import * as shimRecovery from '../deploy-legacy-shim';
import { assertLegacyBuildEvidence, assertLegacyLoaderEvidence, calculateLegacySpace, legacyHooks, type LegacyBuildEvidence, type LegacyPorts, type LoaderEvidence } from "../deploy-ledger-bootstrap";
import { actionId, artifactPath, canonicalJson, type Artifact, type Request } from "../deploy-wire";
// @ts-expect-error Release utility is JavaScript and has no separate declaration.
import { registerLegacySelectionProbe } from "../../../../scripts/release/legacy-selection-probe.mjs";
// @ts-expect-error Release utility is JavaScript and has no separate declaration.
import { syntheticLedgerReadiness } from "../../../../scripts/release/ledger-readiness.mjs";

const run = "00000000-0000-4000-8000-000000000001";
const action = "a".repeat(64);
const at = { run, action, slot:"act" };
const oldBytes = Buffer.from('export default function(pi) { globalThis.openSpider(); pi.on("session_start", () => {}); }\n');
const compareRefs = (a:unknown,b:unknown) => {
  const left = canonicalScopedJson(a), right = canonicalScopedJson(b);
  return left < right ? -1 : left > right ? 1 : 0;
};

function fixture() {
  const root = mkdtempSync(join(process.env.TMPDIR!, "legacy-loader-"));
  onTestFinished(() => rmSync(root, { recursive:true, force:true }));
  const site = { ...deployFakes().site, root, agentDir:join(root,"agent"), runDir:join(root,"runs") };
  mkdirSync(join(root,"agent","extensions"), { recursive:true, mode:0o700 });
  mkdirSync(join(site.runDir,run,action,"act"), { recursive:true, mode:0o700 });
  const shim = join(root,"agent","extensions","spider.ts");
  writeFileSync(shim, oldBytes, { mode:0o640 });
  return { root, site, shim };
}

// A fake loader executes the extension that a new Pi would read from the path.
function startPi(shim:string) {
  let opens = 0;
  const notices:string[] = [];
  const events = new Map<string,(event:unknown,ctx:unknown)=>void>();
  const sandbox = { openSpider:() => { opens++; }, process:{stderr:{write:(text:string) => notices.push(text)}}, extension:undefined as unknown };
  runInNewContext(readFileSync(shim,"utf8").replace("export default", "globalThis.extension ="), sandbox);
  (sandbox.extension as (pi:unknown)=>void)({on:(name:string,handler:(event:unknown,ctx:unknown)=>void) => events.set(name,handler)});
  events.get("session_start")?.({}, {hasUI:true,ui:{notify:(text:string) => notices.push(text)}});
  return {opens, notices};
}

it("old loader ignores marker but a fenced manual launch displays the run without opening Spider", async () => {
  const {root,site,shim} = fixture();
  writeFileSync(join(root,"maintenance-marker"), run);
  expect(startPi(shim).opens).toBe(1);
  const journal = saveLegacyFence(site,at,captureLegacyShim(shim));
  await installLegacyFence(site,at,journal,async () => {});
  const launched = startPi(shim);
  expect(launched.opens).toBe(0);
  expect(launched.notices.join(" ")).toContain(run);
  expect(observeLegacyFence(site,at,journal)).toBe("after");
});

it.each([false,true])('inert loader only notifies, without store, service, DB or journal activity (reload: %s)',async reload=>{
  const {site,shim}=fixture();
  const effects:string[]=[],notices:string[]=[];
  const sandbox={
    openSpider(){effects.push('store');},startService(){effects.push('service');},
    openDatabase(){effects.push('database');},writeJournal(){effects.push('journal');},
    process:{stderr:{write:(message:string)=>notices.push(message)}},extension:undefined as unknown,
  };
  const handlers=new Map<string,(event:unknown,ctx:unknown)=>void>();
  const pi={on:(event:string,handler:(event:unknown,ctx:unknown)=>void)=>handlers.set(event,handler)};
  function load(){
    handlers.clear();sandbox.extension=undefined;
    runInNewContext(readFileSync(shim,'utf8').replace('export default','globalThis.extension ='),sandbox,
      {contextCodeGeneration:{strings:false,wasm:false}});
    (sandbox.extension as (api:typeof pi)=>void)(pi);
    expect([...handlers.keys()]).toEqual(['session_start']);
    handlers.get('session_start')!({}, {hasUI:reload,ui:{notify:(message:string)=>notices.push(message)}});
  }
  if(reload){load();expect(effects).toEqual(['store']);}
  const before=[...effects],journal=saveLegacyFence(site,at,captureLegacyShim(shim));
  await installLegacyFence(site,at,journal,async()=>{});
  expect(captureLegacyShim(shim).sha256).toBe('af9632e98c559169a0059c3f585bf6690d515ec4bc2354e781929a3725ac810b');
  load();expect(effects).toEqual(before);expect(notices).toEqual([expect.stringContaining(run)]);
});

it('reuses an exact fence journal and inert shim after an interrupted write',async()=>{
  const {site,shim}=fixture(),original=captureLegacyShim(shim);
  const journal=saveLegacyFence(site,at,original);
  expect(saveLegacyFence(site,at,original)).toEqual(journal);
  const file=artifactPath(site,at.run,at.action,at.slot,journal.name),saved=readFileSync(file);
  writeFileSync(file,'conflict');
  expect(()=>saveLegacyFence(site,at,original)).toThrow();
  expect(readFileSync(file,'utf8')).toBe('conflict');
  writeFileSync(file,saved);
  let guards=0;
  await installLegacyFence(site,at,journal,async()=>{guards++;});
  await installLegacyFence(site,at,journal,async()=>{guards++;});
  expect(guards).toBe(3);
  expect(observeLegacyFence(site,at,journal)).toBe('after');
});

it('cleans the fence temporary file if a later guard fails',async()=>{
  const {site,shim}=fixture(),journal=saveLegacyFence(site,at,captureLegacyShim(shim));let calls=0;
  await expect(installLegacyFence(site,at,journal,async()=>{if(++calls===2)throw Error('guard');})).rejects.toThrow('guard');
  expect(observeLegacyFence(site,at,journal)).toBe('before');
  expect(readdirSync(join(site.agentDir,'extensions')).filter(name=>name.startsWith('.spider-fence-'))).toEqual([]);
});

it("worker dies after inert rename: a fresh observation permits exact old bytes and mode to be recovered", async () => {
  const {site,shim} = fixture();
  const before = captureLegacyShim(shim);
  const journal = saveLegacyFence(site,at,before);
  expect(observeLegacyFence(site,at,journal)).toBe("before");
  await installLegacyFence(site,at,journal,async () => {});
  expect(observeLegacyFence(site,at,journal)).toBe("after");
  await recoverLegacyShim(site,at,journal,async () => {});
  expect(readFileSync(shim)).toEqual(oldBytes);
  expect(statSync(shim).mode & 0o7777).toBe(0o640);
  expect(startPi(shim).opens).toBe(1);
});

it('restores a held shim to its exact original bytes and replays its chained receipt',async()=>{
  const {site,shim}=fixture(),original=captureLegacyShim(shim),journal=saveLegacyFence(site,at,original);
  await installLegacyFence(site,at,journal,async()=>{});
  const holdData=Buffer.from(canonicalJson({run,reason:'pause-failed'})),holdName='pause-hold.json';
  writeFileSync(artifactPath(site,run,action,'act',holdName),holdData,{mode:0o600});
  const hold={from:at,artifact:{name:holdName,bytes:holdData.length,sha256:createHash('sha256').update(holdData).digest('hex')}};
  const recover=(shimRecovery as unknown as {restoreHeldLegacy?:Function}).restoreHeldLegacy;
  expect(recover).toBeTypeOf('function');
  let guards=0;await expect(recover!(site,at,journal,original,hold,async()=>{if(++guards===4)throw Error('interrupted');})).rejects.toThrow();
  expect(readFileSync(shim)).toEqual(oldBytes);
  const receipt=await recover!(site,at,journal,original,hold,async()=>{});
  expect(readFileSync(shim)).toEqual(oldBytes);expect(statSync(shim).mode & 0o7777).toBe(original.mode);
  expect(await recover!(site,at,journal,original,hold,async()=>{})).toEqual(receipt);
  writeFileSync(shim,'conflicting loader');
  await expect(recover!(site,at,journal,original,hold,async()=>{})).rejects.toThrow('legacy-shim-unverified');
});

it("second loader or unguarded prompt refuses before maintenance", () => {
  const {root,site,shim} = fixture();
  const second = join(root,"agent","extensions","other.ts");
  writeFileSync(second,oldBytes,{mode:0o600});
  const evidence:LoaderEvidence = {
    routes:[{kind:"implicit",complete:true,paths:[shim]}, {kind:"explicit",complete:true,paths:[]},
      {kind:"package",complete:true,paths:[]}, {kind:"recovery",complete:true,paths:[]}],
    active:[shim],blocked:{input:true,automatic:true,reload:true},
  };
  const valid = assertLegacyLoaderEvidence(evidence);
  expect(valid.path).toBe(shim);
  const attempts = [
    {...evidence,routes:evidence.routes.map(row => row.kind === "explicit" ? {...row,paths:[second]} : row)},
    {...evidence,routes:evidence.routes.map(row => row.kind === "explicit" ? {...row,paths:[join(root,"missing.ts")]} : row)},
    {...evidence,blocked:{...evidence.blocked,input:false}},
    {...evidence,routes:evidence.routes.map(row => row.kind === "recovery" ? {...row,complete:false} : row)},
  ];
  let maintenance = 0;
  for (const attempt of attempts) {
    expect(() => { const snapshot = assertLegacyLoaderEvidence(attempt); maintenance++; saveLegacyFence(site,at,snapshot); }).toThrow();
  }
  expect(maintenance).toBe(0);
  expect(readFileSync(shim)).toEqual(oldBytes);
});

it("accounts for both backups and every scratch use on the volume that will hold them", () => {
  const reserve = {backupA:10,backupB:10,validation:10,staging:10,collector:10,migration:10};
  expect(calculateLegacySpace([{device:"one",free:65,safety:5,reserve}])).toEqual([{device:"one",bytes:65}]);
  expect(() => calculateLegacySpace([{device:"one",free:64,safety:5,reserve}])).toThrow();
  expect(() => calculateLegacySpace([{device:"one",free:100,safety:5,reserve:{...reserve,backupB:0}}])).toThrow();
  expect(() => calculateLegacySpace([{device:"one",free:100,safety:5,reserve},{device:"one",free:100,safety:5,reserve}])).toThrow();
});

it("stale build or a different live selection refuses before maintenance", () => {
  const {root,site} = fixture(), file = join(root,"session.jsonl"), revision = "b".repeat(40);
  const marker = `SPIDER_BUILD_ID=bbbbbbb@2026-01-01T00:00:00.000Z v0.1.0\nSPIDER_BUILD_COMMIT=${revision}`;
  const rows = [
    {type:"session",version:3,id:run,timestamp:"2026-01-01T00:00:00.000Z",cwd:root},
    {type:"model_change",id:"a",parentId:null,timestamp:"2026-01-01T00:00:01.000Z",provider:"fixture",modelId:"router"},
    {type:"thinking_level_change",id:"b",parentId:"a",timestamp:"2026-01-01T00:00:02.000Z",thinkingLevel:"high"},
    {type:"message",id:"c",parentId:"b",timestamp:"2026-01-01T00:00:03.000Z",message:{role:"assistant",provider:"physical",model:"different",content:[],timestamp:1}},
  ];
  writeFileSync(file,rows.map(row => JSON.stringify(row)).join("\n")+"\n",{mode:0o600});
  const label = "bbbbbbb@2026-01-01T00:00:00.000Z v0.1.0";
  const approved = {revision,tree:"1".repeat(64),marker,bundle:"2".repeat(64),executable:"3".repeat(64),helper:"4".repeat(64)};
  const session = {home:{sessionId:run,machine:site.machine,epoch:1,owner:{pid:41,birth:"birth"},role:"ordinary" as const,build:label},
    kind:"managed" as const,launcher:"herdr-pane" as const,uid:process.getuid!(),createdAt:1,boot:"boot",core:"core",terminal:"term",cwd:root,file,
    provider:"fixture",model:"router",thinking:"high" as const};
  const evidence:LegacyBuildEvidence = {machine:site.machine,approved,installed:{revision,tree:approved.tree,marker,bundle:approved.bundle,helper:approved.helper},sessions:[session],
    census:{complete:true,unknown:0,owners:[{session:run,pid:41,birth:"birth",uid:session.uid,boot:"boot",build:label,bundle:approved.bundle,executable:approved.executable}]}};
  expect(() => assertLegacyBuildEvidence(evidence)).not.toThrow();
  for (const bad of [
    {...evidence,installed:{...evidence.installed,marker:marker.replace("2026-01-01","2026-01-02")}},
    {...evidence,census:{...evidence.census,owners:[{...evidence.census.owners[0],bundle:"5".repeat(64)}]}},
    {...evidence,census:{...evidence.census,owners:[{...evidence.census.owners[0],selection:{provider:"fixture",model:"other",thinking:"high" as const}}]}},
    {...evidence,census:{...evidence.census,unknown:1}},
  ]) expect(() => assertLegacyBuildEvidence(bad)).toThrow();
  writeFileSync(file,[rows[0],{...rows[2],parentId:null}].map(row=>JSON.stringify(row)).join("\n")+"\n",{mode:0o600});
  expect(()=>assertLegacyBuildEvidence(evidence)).toThrow();
  const live={...evidence.census.owners[0],selection:{provider:"fixture",model:"router",thinking:"high" as const}};
  expect(()=>assertLegacyBuildEvidence({...evidence,census:{...evidence.census,owners:[live]}})).not.toThrow();
});

it("orders mixed-case evidence paths as the canonical inspector does", () => {
  const refs = [{part:"a",file:"/case/a"},{part:"a",file:"/case/B"}];
  expect(refs.sort(compareRefs).map(ref => ref.file)).toEqual(["/case/B","/case/a"]);
});

it("readiness exercises the real format-2 collector and inspector on a disposable v14 fixture", async () => {
  const f = nativeInput(true);
  chmodSync(f.control,0o700);
  const source = join(f.control,"sources.json"), partFile = join(f.control,"part.json"), manifest = join(f.control,"bundle.json");
  writeFileSync(source,JSON.stringify(f.sources[0]),{mode:0o600});
  collectToFile("fixture",source,partFile,2);
  const partBytes = readFileSync(partFile), part = JSON.parse(partBytes.toString()) as {version:number;files:{path:string}[]};
  expect(part.version).toBe(2);
  const partSha = createHash("sha256").update(partBytes).digest("hex");
  const refs = part.files.map(file => ({part:partSha,file:file.path})).sort(compareRefs);
  const bundle = {version:1,cohort:"fixture",parts:[{sha256:partSha,content:part}],writers:refs,stores:refs,holders:[],resolutions:[]};
  writeFileSync(manifest,JSON.stringify(bundle),{mode:0o600});
  const sha256 = createHash("sha256").update(readFileSync(manifest)).digest("hex");
  const inspectedSha256 = createHash("sha256").update(canonicalScopedJson(bundle)).digest("hex");
  const out:string[] = [];
  expect(await roamMain(["control","migrate","inspect","--manifest",manifest],{out:text => out.push(text),err:() => {}})).toBe(0);
  const inspected = JSON.parse(out.join(""));
  expect(inspected.sha256).toBe(inspectedSha256);
  expect(inspected.impacts).toEqual(expect.arrayContaining([expect.objectContaining({machine:f.sources[0].machine,file:f.workFiles[0],status:"candidate"})]));
  expect(inspectedSha256).not.toBe(sha256);
  const proof = await syntheticLedgerReadiness(roamMain,{manifest,sha256,inspectedSha256,candidate:f.workFiles[0],machine:f.sources[0].machine});
  expect(proof).toMatchObject({sha256,inspectedSha256,format:2,candidate:f.workFiles[0]});
  const missing = join(f.sources[0].projects[0].project,"missing.db"), badSource = join(f.control,"missing-sources.json"), badPart = join(f.control,"missing-part.json"), badManifest = join(f.control,"missing-bundle.json");
  writeFileSync(badSource,JSON.stringify({...f.sources[0],additional:[{path:missing,scope:"worktree",project:f.sources[0].projects[0].project}]}),{mode:0o600});
  collectToFile("fixture",badSource,badPart,2);
  const badBytes = readFileSync(badPart), badContent = JSON.parse(badBytes.toString()) as {files:{path:string}[]};
  const badPartSha = createHash("sha256").update(badBytes).digest("hex");
  const badRefs = badContent.files.map(file => ({part:badPartSha,file:file.path})).sort(compareRefs);
  const badBundle = {version:1,cohort:"fixture",parts:[{sha256:badPartSha,content:badContent}],writers:badRefs,stores:badRefs,holders:[],resolutions:[]};
  writeFileSync(badManifest,JSON.stringify(badBundle),{mode:0o600});
  const badOut:string[] = [];
  expect(await roamMain(["control","migrate","inspect","--manifest",badManifest],{out:text => badOut.push(text),err:() => {}})).toBe(0);
  expect(JSON.parse(badOut.join("")).impacts).toEqual(expect.arrayContaining([expect.objectContaining({file:missing,status:"hold"})]));
  await expect(syntheticLedgerReadiness(roamMain,{manifest:badManifest,sha256:createHash("sha256").update(readFileSync(badManifest)).digest("hex"),
    inspectedSha256:createHash("sha256").update(canonicalScopedJson(badBundle)).digest("hex"),candidate:f.workFiles[0],machine:f.sources[0].machine})).rejects.toThrow();
});

it("synthetic hooks require bound proof before fencing and hold without a restore wrapper", async () => {
  const {root,site,shim} = fixture(), rev = "b".repeat(40), tree = "1".repeat(64), helper = "4".repeat(64), zero = "0".repeat(64);
  const marker = `SPIDER_BUILD_ID=bbbbbbb@2026-01-01T00:00:00.000Z v0.1.0\nSPIDER_BUILD_COMMIT=${rev}`;
  const approved = {revision:rev,tree,marker,bundle:"2".repeat(64),executable:"3".repeat(64),helper};
  const build:LegacyBuildEvidence = {machine:site.machine,approved,installed:{revision:rev,tree,marker,bundle:approved.bundle,helper},sessions:[],census:{complete:true,unknown:0,owners:[]}};
  const loaders:LoaderEvidence = {routes:[{kind:"implicit",complete:true,paths:[shim]},{kind:"explicit",complete:true,paths:[]},
    {kind:"package",complete:true,paths:[]},{kind:"recovery",complete:true,paths:[]}],active:[shim],blocked:{input:true,automatic:true,reload:true}};
  const release = {archiveSha256:"5".repeat(64),releaseSha256:"6".repeat(64),build:"new",pi:"1.6.0",lockSha256:"7".repeat(64),readyAt:1,schema:15};
  const cut = {id:"ledger-v15" as const,mode:"trial" as const,attempt:run,approval:"8".repeat(64),scope:"9".repeat(64),release:release.releaseSha256,
    old:{[site.machine]:tree},helperManifestSha256:'a'.repeat(64),helper:helperPins([site.machine],helper),policy:"a".repeat(64),window:{start:0,end:100},environment:"isolated" as const};
  const input:Artifact = {name:"spec.json",sha256:zero,bytes:0};
  function request(step:"stage"|"pause"|"restart", ordinal:number, data:unknown):Request & {inputsSha256:string} {
    const inputsSha256 = createHash("sha256").update(canonicalJson(data)).digest("hex");
    return {version:1,run,target:site.machine,action:actionId(run,site.machine,step,input.sha256,ordinal),parent:run,ordinal,revision:0,intentAt:1,
      step,verb:step,role:"act",nonce:"00000000-0000-4000-8000-000000000003",specSha256:zero,workerSha256:zero,input,inputsSha256};
  }
  const stageRequest = request("stage",0,{}), stage:Artifact = {name:"stage.json",sha256:"c".repeat(64),bytes:3};
  const reserve = {backupA:10,backupB:10,validation:10,staging:10,collector:10,migration:10};
  let inputs:unknown = {};
  const p:LegacyPorts = {cut,async inventory() {throw Error('catalog-before-stop');},
    async active() {return {revision:rev,build:marker,tree,loaders:[shim]};},async blocked() {return {ok:true};},async verifyStage(_site,q) {expect(q.action).toBe(stageRequest.action);return stage;},
    async probe() {return {scope:cut.scope,policy:cut.policy,build,loaders,space:[{device:"one",free:100,safety:5,reserve}],reservations:[{device:"one",bytes:65,verified:true}],
      oldSchema:14,newSchema:15,stageRequest,stage,readiness:{name:"receipt.json",bytes:123,sha256:"e".repeat(64)},
      wrapper:{approved:"a".repeat(64),observed:"a".repeat(64)}};},
    readInputs(_site,q,parse) {if (!("inputsSha256" in q) || q.inputsSha256 !== createHash("sha256").update(canonicalJson(inputs)).digest("hex")) throw Error("bad-input");return parse(inputs);}};
  const hooks = legacyHooks(p), capability = await hooks.preflight(site,release,at);
  expect(capability.name).toBe("legacy-capability.json");
  const good = await p.probe!(site,release,at);
  const refusals:LegacyPorts[] = [
    {...p,probe:undefined},
    {...p,async blocked() {return {ok:false,reason:"input"};}},
    {...p,async active() {return {revision:rev,build:marker.replace("2026-01-01","2026-01-02"),tree,loaders:[shim]};}},
    {...p,async probe() {return {...good,oldSchema:15};}},
    {...p,async probe() {return {...good,wrapper:{...good.wrapper,observed:"f".repeat(64)}};}},
    {...p,async probe() {return {...good,reservations:[]};}},
  ];
  for (const [index,ports] of refusals.entries()) {
    const other = {run,action:String(index+1).repeat(64),slot:"act"};
    mkdirSync(join(site.runDir,run,other.action,"act"),{recursive:true,mode:0o700});
    await expect(legacyHooks(ports).preflight(site,release,other)).rejects.toThrow();
  }
  expect(readFileSync(shim)).toEqual(oldBytes);
  inputs = {capability:{artifact:capability,from:at}};
  const fence = request("pause",0,inputs); mkdirSync(join(site.runDir,run,fence.action,"act"),{recursive:true,mode:0o700});
  await expect(hooks.fence(site,fence)).rejects.toThrow('legacy-capability-unverified');
  let guards=0;
  const original=captureLegacyShim(shim),fenceAt={run,action:fence.action,slot:'act'};
  const prepared=saveLegacyFence(site,fenceAt,original);
  const journal = await hooks.fence(site,fence,async()=>{guards++;});
  expect(journal).toEqual(prepared);
  expect(guards).toBe(2);
  expect(startPi(shim).opens).toBe(0);
  expect(await hooks.fence(site,fence,async()=>{guards++;})).toEqual(journal);
  expect(guards).toBe(3);
  inputs = {journal:{artifact:journal,from:{run,action:fence.action,slot:"act"}}};
  const restore = request("restart",0,inputs); mkdirSync(join(site.runDir,run,restore.action,"act"),{recursive:true,mode:0o700});
  await expect(hooks.restoreShim(site,restore)).rejects.toThrow("legacy-wrapper-unavailable");
  expect(startPi(shim).opens).toBe(0);
  const withoutProbe:LegacyPorts = {...p,probe:undefined};
  await expect(legacyHooks(withoutProbe).preflight(site,release,at)).rejects.toThrow();
});

it("a temporary listener records the live restored selection once", async () => {
  const observations:unknown[] = [];
  let listener:((event:unknown,ctx:unknown)=>Promise<void>)|undefined;
  const pi = {
    on(name:string,handler:(event:unknown,ctx:unknown)=>Promise<void>) {
      expect(name).toBe("session_start"); listener = handler;
      return () => { listener = undefined; };
    },
    getThinkingLevel:() => "high",
  };
  registerLegacySelectionProbe(pi, async (value:unknown) => { observations.push(value); });
  const start = listener!;
  await start({reason:"startup"},{model:{provider:"fixture",id:"router"},thinkingLevel:"high",
    sessionManager:{getSessionId:() => run,getSessionFile:() => "/session.jsonl",getLeafId:() => "leaf"}});
  expect(observations).toEqual([{session:run,file:"/session.jsonl",leaf:"leaf",provider:"fixture",model:"router",thinking:"high",pid:process.pid}]);
  expect(listener).toBeUndefined();
  await start({reason:"reload"},{model:{provider:"other",id:"other"},thinkingLevel:"low",sessionManager:{}});
  expect(observations).toHaveLength(1);
});

it("malformed restored-session paths cannot produce selection evidence", async () => {
  const observations:unknown[] = [];
  let listener:((event:unknown,ctx:unknown)=>Promise<void>)|undefined;
  const pi = {on(_name:string,handler:(event:unknown,ctx:unknown)=>Promise<void>) {listener = handler; return () => {};},getThinkingLevel:() => "high"};
  registerLegacySelectionProbe(pi,async (value:unknown) => {observations.push(value);});
  await expect(listener!({reason:"startup"},{model:{provider:"fixture",id:"router"},thinkingLevel:"high",
    sessionManager:{getSessionId:() => run,getSessionFile:() => "/bad\npath",getLeafId:() => "leaf"}})).rejects.toThrow();
  expect(observations).toEqual([]);
});

it("an unguarded prompt refuses the fence and leaves the old loader unchanged", async () => {
  const {site,shim} = fixture();
  const journal = saveLegacyFence(site,at,captureLegacyShim(shim));
  await expect(installLegacyFence(site,at,journal,async () => { throw Error("input-not-blocked"); })).rejects.toThrow("input-not-blocked");
  expect(observeLegacyFence(site,at,journal)).toBe("before");
  expect(readFileSync(shim)).toEqual(oldBytes);
});

it.each(['original','saved','inert'] as const)('restoration rechecks a held pause at the %s shim without issuing a permit',async phase=>{
  const {site,shim}=fixture(),snapshot=captureLegacyShim(shim);
  if (phase!=="original") {
    const journal=saveLegacyFence(site,at,snapshot);
    if(phase==="inert")await installLegacyFence(site,at,journal,async()=>{});
  }
  const before=readFileSync(shim);
  await expect(reconcileHeldShim(site,at,snapshot,async()=>{throw Error('restarter-unverified');})).rejects.toThrow();
  expect(readFileSync(shim)).toEqual(before);
  await expect(reconcileHeldShim(site,at,{...snapshot,sha256:'b'.repeat(64)},async()=>{})).rejects.toThrow();
  expect(readFileSync(shim)).toEqual(before);
  const ref=await reconcileHeldShim(site,at,snapshot,async()=>{});
  expect(observeLegacyFence(site,at,ref)).toBe('after');
  expect(startPi(shim).opens).toBe(0);
  expect(await reconcileHeldShim(site,at,snapshot,async()=>{})).toEqual(ref);
});
