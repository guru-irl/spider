import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { exactLaunchArgv } from "@spider/herdr/sessions/launch-limits";
import { launchHandoffPath } from "@spider/herdr/sessions/launch-handoff";
import { expect, onTestFinished, test, vi } from "vitest";
import { deployFakes } from "./deploy-fakes";
import { adoptionProvider, checkAdoption, checkFinalAdoption, checkPeerBindings, createHealthProvider, createAdoptionProvider, type AdoptionPorts, type HealthPorts } from "../deploy-health";
import { setAdmission } from "../deploy-admission";
import { actionId, artifactPath, canonicalJson, type Request, type Session, type Site } from "../deploy-wire";

function replace(file:string, bytes:Buffer):void { const next = `${file}.next`; writeFileSync(next,bytes,{mode:0o600,flag:"wx"}); renameSync(next,file); }
const source = vi.hoisted(() => ({ observe: vi.fn(), bound: vi.fn() }));
vi.mock("../deploy-processes", async importOriginal => ({ ...await importOriginal<typeof import("../deploy-processes")>(), observeProcesses: source.observe }));
vi.mock("../deploy-admission", async importOriginal => ({ ...await importOriginal<typeof import("../deploy-admission")>(), readBoundLaunch: source.bound }));

function fixture() {
  const root = mkdtempSync(join(tmpdir(), "adoption-"));
  onTestFinished(() => { source.observe.mockReset(); source.bound.mockReset(); rmSync(root, { recursive: true, force: true }); });
  const site = { ...deployFakes().site, root, agentDir: root, runDir: join(root, "runs") };
  const sessionId = "00000000-0000-4000-8000-000000000001", file = join(root, "session.jsonl");
  const lines = [
    {type:"session",version:3,id:sessionId,timestamp:"2026-01-01T00:00:00.000Z",cwd:root},
    {type:"model_change",id:"a",parentId:null,timestamp:"2026-01-01T00:00:01.000Z",provider:"fixture",modelId:"router"},
    {type:"thinking_level_change",id:"b",parentId:"a",timestamp:"2026-01-01T00:00:02.000Z",thinkingLevel:"high"},
    {type:"message",id:"c",parentId:"b",timestamp:"2026-01-01T00:00:03.000Z",message:{role:"assistant",provider:"physical",model:"physical",content:[],timestamp:1}},
  ];
  writeFileSync(file, lines.map(line => JSON.stringify(line)).join("\n") + "\n", { mode: 0o600 });
  const uid = process.getuid!(), build = "abcdef0@2026-01-01T00:00:03.000Z v1.0.0";
  const home = {sessionId,machine:site.machine,epoch:1,owner:{pid:11,birth:"old-birth"},role:"ordinary" as const,build:"abcdef0@2026-01-01T00:00:00.000Z v1.0.0"};
  const row:Session = {home,kind:"managed",launcher:"herdr-pane",uid,createdAt:100,boot:"boot",core:"core",terminal:"old",cwd:root,file,provider:"fixture",model:"router",thinking:"high",placement:{space:null,tab:null}};
  const liveHome = {...home,owner:{pid:11,birth:"new-birth"},build};
  const live = {
    presence:{version:1,sessionId,pid:11,startIdentity:"new-birth",sessionFile:file,sessionName:null,kind:"top-level",hcAddress:"core:new",mode:"tui",extensionArguments:[],build:{sha:"abcdef0",builtAt:"2026-01-01T00:00:03.000Z",version:"1.0.0",dirty:false},selection:{provider:"fixture",model:"router",thinking:"high"}},
    lock:{identity:{pid:11,startIdentity:"new-birth"},bootId:"boot",pendingOperationId:null,pendingFile:null,pendingCoreId:null,operationId:null},
    process:{kind:"live",pid:11,birth:"new-birth",uid,pi:true,executable:"/fixture/node"},
    terminal:{id:"new",address:"core:new",core:"core",createdAt:101,pid:11,birth:"new-birth",cwd:root,placement:{space:null as string|null,tab:null as string|null},members:[]},home:liveHome,
  };
  mkdirSync(join(root,"intercom"),{mode:0o700});
  writeFileSync(join(root,"intercom","broker-build.json"),JSON.stringify({version:1,pid:51,birth:"new-broker",boot:"boot",sha256:"a".repeat(64)}),{mode:0o600});
  const snapshot = {boot:"boot",uid,jobs:[],busy:[],details:[],auxiliaries:[{pid:51,birth:"new-broker",uid,kind:"broker" as const}],holders:[],unknown:0,unknownWriters:[] as import("../deploy-processes").UnknownWriter[],rosterProblems:[],absent:[{pid:11,birth:"old-birth"}],rows:[live]};
  source.observe.mockImplementation(async () => snapshot);
  const run = "00000000-0000-4000-8000-000000000003", action = "f".repeat(64), from = {run,action,slot:"act"};
  mkdirSync(join(site.runDir,run,action,"act"),{recursive:true,mode:0o700});
  const launch = {run,action,session:sessionId,argv:[...exactLaunchArgv("/bin/sh","/fixture/pi",file,{soft:65536,hard:65536},
    {globalRoot:site.root,agentDirectory:site.agentDir,handoffFile:launchHandoffPath(join(site.root,"herdr"),action)},
    {provider:row.provider,model:row.model,thinking:row.thinking})],cwd:root,
    selection:{provider:"fixture",model:"router",thinking:"high"},terminal:{prior:"old",new:"new"},bound:{pid:11,birth:"new-birth",boot:"boot"}};
  const artifact = {name:"launch.json",sha256:"",bytes:0};
  const writeLaunch = () => { const bytes = Buffer.from(canonicalJson(launch)); replace(artifactPath(site,run,action,"act",artifact.name),bytes); artifact.bytes = bytes.length; artifact.sha256 = createHash("sha256").update(bytes).digest("hex"); };
  writeLaunch();
  const restart = {pi:"/fixture/pi",launch:{artifact,from},previousBrokers:[] as {pid:number;birth:string}[],brokerSha256:"a".repeat(64),run,generation:4};
  source.bound.mockReturnValue({pid:11,birth:"new-birth",session:sessionId,tokenSha256:"b".repeat(64),permit:{run,action,generation:4,session:sessionId}});
  return {site,row,build,snapshot,live,restart,launch,writeLaunch};
}

test("mixed-release peer bindings preserve each route, alias and policy", () => {
  const oldPeer = {machineId:"00000000-0000-4000-8000-000000000005",alias:"old",node:"/usr/node",pi:"/usr/pi",cli:"/old/cli",core:"/usr/hc",globalRoot:"/old"};
  const newPeer = {...oldPeer,machineId:"00000000-0000-4000-8000-000000000006",alias:"new",cli:"/new/cli",globalRoot:"/new"};
  const expected = {peers:[oldPeer,newPeer],routes:[oldPeer,newPeer],policySha256:"a".repeat(64)};
  expect(checkPeerBindings(expected,{...expected,peers:[newPeer,oldPeer]})).toBe(true);
  expect(checkPeerBindings(expected,{...expected,routes:[oldPeer,{...newPeer,cli:"/old/cli"}]})).toBe(false);
  expect(checkPeerBindings(expected,{...expected,peers:[oldPeer,{...newPeer,alias:"other"}]})).toBe(false);
  expect(checkPeerBindings(expected,{...expected,policySha256:"b".repeat(64)})).toBe(false);
});

test("a failed sync on an eligible peer is a health hold", async () => {
  const root = mkdtempSync(join(tmpdir(), "health-"));
  onTestFinished(() => rmSync(root,{recursive:true,force:true}));
  const site = {...deployFakes().site,root,agentDir:root,runDir:join(root,"runs")};
  const settings = join(root,"settings.json"); writeFileSync(settings,"settings",{mode:0o600});
  const digest = createHash("sha256").update("settings").digest("hex"), run = "00000000-0000-4000-8000-000000000003", sha = "a".repeat(64), peer = "00000000-0000-4000-8000-000000000005";
  const q:Request = {version:1,run,target:site.machine,parent:run,ordinal:1,revision:1,intentAt:100,step:"health",verb:"health",role:"observe",nonce:"00000000-0000-4000-8000-000000000004",specSha256:sha,workerSha256:sha,inputsSha256: null,input:{name:"spec.json",sha256:sha,bytes:100},action:actionId(run,site.machine,"health",sha,1)};
  const input = {version:1,generation:4,settings:{path:settings,sha256:digest},jobs:[],eligiblePeers:[peer]};
  let sync = "ok";
  const ports:HealthPorts = {readInputs<T>(_site:Site,_q:Request,parse:(v:unknown)=>T):T{return parse(input);},
    async inspect() {return {doctor:"ok",status:"ok",sync:"ok",jobs:[],peers:[{machine:peer,doctor:"ok",status:"ok",sync}]};},
    async sync() {},async fence(){return true;},async journal(_site,_q,_n,_d,work){return work();}};
  const provider = createHealthProvider(ports);
  await expect(provider.observe(site,q,q.nonce)).resolves.toMatchObject({facts:{health:{doctor:"ok",status:"ok",sync:"ok"}}});
  sync = "fail";
  await expect(provider.observe(site,q,q.nonce)).rejects.toThrow();
  sync = "ok";
  ports.inspect = async () => ({doctor:"ok",status:"ok",sync:"ok",jobs:[],peers:[{machine:peer,doctor:"ok",status:"ok",sync:"ok"},{machine:"00000000-0000-4000-8000-000000000006",doctor:"warn",status:"ok",sync:"ok"}]});
  await expect(provider.observe(site,q,q.nonce)).rejects.toThrow();
});

test("active service ownership must be new after the prior inventory", async () => {
  const root = mkdtempSync(join(tmpdir(), "health-")); onTestFinished(() => rmSync(root,{recursive:true,force:true}));
  const site = {...deployFakes().site,root,agentDir:root,runDir:join(root,"runs")}, settings = join(root,"settings.json");
  writeFileSync(settings,"settings",{mode:0o600});
  const sha = "a".repeat(64), run = "00000000-0000-4000-8000-000000000003";
  const q:Request = {version:1,run,target:site.machine,parent:run,ordinal:1,revision:1,intentAt:100,step:"health",verb:"health",role:"observe",nonce:"00000000-0000-4000-8000-000000000004",specSha256:sha,workerSha256:sha,inputsSha256: null,input:{name:"spec.json",sha256:sha,bytes:100},action:actionId(run,site.machine,"health",sha,1)};
  const prior = {mode:"supervisor" as const,label:"service",definitionSha256:sha,node:"/usr/node",path:"/installed/cli",active:true as const,pid:10,birth:"old"}, current = {...prior,birth:"new"};
  const input = {version:1,generation:4,settings:{path:settings,sha256:createHash("sha256").update("settings").digest("hex")},jobs:[prior],eligiblePeers:[]};
  const ports:HealthPorts = {readInputs<T>(_site:Site,_q:Request,parse:(v:unknown)=>T):T{return parse(input);},
    async inspect(){return {doctor:"ok",status:"ok",sync:"ok",jobs:[current],peers:[]};},async sync(){},async fence(){return true;},async journal(_site,_q,_n,_d,work){return work();}};
  const provider = createHealthProvider(ports);
  await expect(provider.observe(site,q,q.nonce)).resolves.toBeDefined();
  current.birth = "old";
  await expect(provider.observe(site,q,q.nonce)).rejects.toThrow();
});

test("a healthy empty box does not wait for a stopped sibling", async () => {
  const root = mkdtempSync(join(tmpdir(), "health-"));
  onTestFinished(() => rmSync(root,{recursive:true,force:true}));
  const site = {...deployFakes().site,root,agentDir:root,runDir:join(root,"runs")};
  const settings = join(root,"settings.json"); writeFileSync(settings,"settings",{mode:0o600});
  const sha = "a".repeat(64), run = "00000000-0000-4000-8000-000000000003";
  const q:Request = {version:1,run,target:site.machine,parent:run,ordinal:1,revision:1,intentAt:100,step:"health",verb:"health",role:"observe",nonce:"00000000-0000-4000-8000-000000000004",specSha256:sha,workerSha256:sha,inputsSha256: null,input:{name:"spec.json",sha256:sha,bytes:100},action:actionId(run,site.machine,"health",sha,1)};
  const input = {version:1,generation:4,settings:{path:settings,sha256:createHash("sha256").update("settings").digest("hex")},jobs:[],eligiblePeers:[]};
  const ports:HealthPorts = {readInputs<T>(_site:Site,_q:Request,parse:(v:unknown)=>T):T{return parse(input);},
    async inspect() {return {doctor:"ok",status:"ok",sync:"ok",jobs:[],peers:[]};},async sync(){throw Error("unexpected");},async fence(){return true;},async journal(_site,_q,_n,_d,work){return work();}};
  await expect(createHealthProvider(ports).observe(site,q,q.nonce)).resolves.toMatchObject({facts:{health:{doctor:"ok",status:"ok",sync:"ok"}}});
});

test("hub sync is journaled once for only the eligible peers", async () => {
  const root = mkdtempSync(join(tmpdir(), "health-"));
  onTestFinished(() => rmSync(root,{recursive:true,force:true}));
  const site = {...deployFakes().site,role:"hub" as const,root,agentDir:root,runDir:join(root,"runs")};
  const settings = join(root,"settings.json"); writeFileSync(settings,"settings",{mode:0o600});
  const digest = createHash("sha256").update("settings").digest("hex"), run = "00000000-0000-4000-8000-000000000003", sha = "a".repeat(64), peer = "00000000-0000-4000-8000-000000000005";
  const q:Request = {version:1,run,target:site.machine,parent:run,ordinal:1,revision:1,intentAt:100,step:"health",verb:"health",role:"act",nonce:"00000000-0000-4000-8000-000000000004",specSha256:sha,workerSha256:sha,inputsSha256: null,input:{name:"spec.json",sha256:sha,bytes:100},action:actionId(run,site.machine,"health",sha,1)};
  mkdirSync(join(site.runDir,run,q.action,"act"),{recursive:true,mode:0o700});
  const input = {version:1,generation:4,settings:{path:settings,sha256:digest},jobs:[],eligiblePeers:[peer]};
  const calls:string[][] = []; let journaled = false;
  const ports:HealthPorts = {readInputs<T>(_site:Site,_q:Request,parse:(v:unknown)=>T):T{return parse(input);},
    async inspect() {return {doctor:"ok",status:"ok",sync:"ok",jobs:[],peers:[{machine:peer,doctor:"ok",status:"ok",sync:"ok"}]};},
    async sync(_site,_q,details) {calls.push([...details.eligiblePeers]);},async fence(){return true;},
    async journal(_site,_q,ordinal,_digest,work){expect(ordinal).toBe(0); if (journaled) throw Error("already-started"); journaled = true; return work();}};
  const provider = createHealthProvider(ports);
  const claim = await provider.act(site,q);
  expect(calls).toEqual([[peer]]);
  expect(claim.name).toBe("claim.json");
  expect(JSON.parse(readFileSync(artifactPath(site,run,q.action,"act","claim.json"),"utf8"))).toMatchObject({health:{doctor:"ok",status:"ok",sync:"ok"}});
  await expect(provider.act(site,q)).rejects.toThrow();
  expect(calls).toEqual([[peer]]);
});

function adoptionFixture() {
  const f = fixture(), rosterAction = "c".repeat(64), from = {run:f.restart.run,action:rosterAction,slot:"act"};
  mkdirSync(join(f.site.runDir,from.run,from.action,"act"),{recursive:true,mode:0o700});
  const writerBytes = Buffer.from(canonicalJson({version:1,auxiliaries:[{pid:50,birth:"old-broker",uid:f.row.uid,kind:"broker"}]}));
  const writers = {artifact:{name:"writers.json",sha256:createHash("sha256").update(writerBytes).digest("hex"),bytes:writerBytes.length},from};
  writeFileSync(artifactPath(f.site,from.run,from.action,from.slot,writers.artifact.name),writerBytes,{mode:0o600});
  const rosterBytes = Buffer.from(canonicalJson({sessions:[f.row],jobs:[],external:{name:"external.json",sha256:"d".repeat(64),bytes:0},writers:writers.artifact,busy:[]}));
  const roster = {artifact:{name:"roster.json",sha256:createHash("sha256").update(rosterBytes).digest("hex"),bytes:rosterBytes.length},from};
  writeFileSync(artifactPath(f.site,from.run,from.action,from.slot,roster.artifact.name),rosterBytes,{mode:0o600});
  const settings = join(f.site.agentDir,"settings.json"); writeFileSync(settings,"settings",{mode:0o600});
  const sha = "a".repeat(64), run = f.restart.run;
  const q:Request = {version:1,run,target:f.site.machine,parent:run,ordinal:2,revision:2,intentAt:100,step:"adoption",verb:"adoption",role:"observe",nonce:"00000000-0000-4000-8000-000000000004",specSha256:sha,workerSha256:sha,inputsSha256: null,input:{name:"spec.json",sha256:sha,bytes:100},action:actionId(run,f.site.machine,"adoption",sha,2),session:f.row.home.sessionId};
  const input = {version:1,generation:4,build:f.build,pi:f.restart.pi,launch:f.restart.launch as typeof f.restart.launch|null,roster,writers,settings:{path:settings,sha256:createHash("sha256").update("settings").digest("hex")},brokerSha256:f.restart.brokerSha256,adopted:[] as {session:string;pid:number;birth:string;launch:typeof f.restart.launch}[],mode:"session" as "session"|"final",strictness:"compatible" as "compatible"|"migration"};
  const calls:string[] = [];
  const ports:AdoptionPorts = {readInputs<T>(_site:Site,_q:Request,parse:(v:unknown)=>T):T{return parse(input);},
    async census(_site,_sessions,strictness) {calls.push(strictness); return f.snapshot as unknown as import("../deploy-processes").ProcessSnapshot;},async fence(){return true; },
  };
  const provider = createAdoptionProvider(ports);
  let sequence = 10, lastCensusPath = "";
  function observe(site = f.site, changes:Partial<Request> = {}) {
    const nonce = `00000000-0000-4000-8000-${String(sequence++).padStart(12,"0")}`, slot = `observe-${nonce.replaceAll("-","")}`;
    mkdirSync(join(site.runDir,q.run,q.action,slot),{recursive:true,mode:0o700});
    lastCensusPath = artifactPath(site,q.run,q.action,slot,"adoption-census.json");
    const request = {...q,...changes,nonce};
    return input.mode === "final" ? checkFinalAdoption(site,request,nonce,ports) : provider.observe(site,request,nonce);
  }
  return {...f,q,input,provider,roster,writers,ports,calls,observe,get lastCensusPath(){return lastCensusPath;}};
}

function addSecond(f:ReturnType<typeof adoptionFixture>, live:boolean) {
  const sessionId = "00000000-0000-4000-8000-000000000009", action = "e".repeat(64), row = structuredClone(f.row);
  row.home = {...row.home,sessionId,owner:{pid:22,birth:"other-old"}}; row.terminal = "other-old-terminal"; row.file = join(f.site.root,"other.jsonl");
  writeFileSync(row.file,readFileSync(f.row.file,"utf8").replaceAll(f.row.home.sessionId,sessionId),{mode:0o600});
  f.snapshot.absent.push({pid:22,birth:"other-old"});
  const rosterBytes = Buffer.from(canonicalJson({sessions:[f.row,row],jobs:[],external:{name:"external.json",sha256:"d".repeat(64),bytes:0},writers:f.writers.artifact,busy:[]}));
  const roster = f.roster;
  replace(artifactPath(f.site,roster.from.run,roster.from.action,roster.from.slot,roster.artifact.name),rosterBytes);
  roster.artifact.bytes = rosterBytes.length; roster.artifact.sha256 = createHash("sha256").update(rosterBytes).digest("hex");
  const launch = {run:f.restart.run,action,session:sessionId,argv:[...exactLaunchArgv("/bin/sh",f.restart.pi,row.file,{soft:65536,hard:65536},
    {globalRoot:f.site.root,agentDirectory:f.site.agentDir,handoffFile:launchHandoffPath(join(f.site.root,"herdr"),action)},
    {provider:row.provider,model:row.model,thinking:row.thinking})],cwd:row.cwd,
    selection:{provider:row.provider,model:row.model,thinking:row.thinking},terminal:{prior:row.terminal,new:"other-new-terminal"},bound:{pid:22,birth:"other-new",boot:row.boot}};
  const from = {run:f.restart.run,action,slot:"act"}, artifact = {name:"launch.json",sha256:"",bytes:0};
  mkdirSync(join(f.site.runDir,from.run,action,"act"),{recursive:true,mode:0o700});
  function writeLaunch() { const bytes = Buffer.from(canonicalJson(launch)); replace(artifactPath(f.site,from.run,action,"act",artifact.name),bytes); artifact.bytes = bytes.length; artifact.sha256 = createHash("sha256").update(bytes).digest("hex"); }
  writeLaunch();
  if (live) {
    const next = structuredClone(f.live);
    next.presence.sessionId = sessionId; next.presence.pid = 22; next.presence.startIdentity = "other-new"; next.presence.sessionFile = row.file; next.presence.hcAddress = "core:other-new-terminal";
    next.lock.identity = {pid:22,startIdentity:"other-new"}; next.process.pid = 22; next.process.birth = "other-new";
    next.terminal.id = "other-new-terminal"; next.terminal.address = "core:other-new-terminal"; next.terminal.pid = 22; next.terminal.birth = "other-new";
    next.home.sessionId = sessionId; next.home.owner = {pid:22,birth:"other-new"}; next.home.build = f.build; f.snapshot.rows.push(next);
  }
  source.bound.mockImplementation((_root:string,id:string) => id === action
    ? {pid:22,birth:"other-new",session:sessionId,tokenSha256:"b".repeat(64),permit:{run:f.restart.run,action,generation:4,session:sessionId}}
    : {pid:11,birth:"new-birth",session:f.row.home.sessionId,tokenSha256:"b".repeat(64),permit:{run:f.restart.run,action:f.restart.launch.from.action,generation:4,session:f.row.home.sessionId}});
  return {row,launch,writeLaunch,reference:{artifact,from}};
}

test.each(["session","final"] as const)("%s adoption rejects a census owner unlike its launch artifact", async mode => {
  const f = adoptionFixture();
  if (mode === "final") {
    f.input.mode = "final"; f.input.launch = null;
    f.input.adopted.push({session:f.row.home.sessionId,pid:44,birth:"unexpected",launch:f.restart.launch});
  }
  const snapshot = structuredClone(f.snapshot), live = snapshot.rows[0];
  live.process.pid = 44; live.process.birth = "unexpected";
  live.presence.pid = 44; live.presence.startIdentity = "unexpected";
  live.lock.identity = {pid:44,startIdentity:"unexpected"};
  live.terminal.pid = 44; live.terminal.birth = "unexpected";
  live.home.owner = {pid:44,birth:"unexpected"};
  f.ports.census = async () => snapshot as unknown as import("../deploy-processes").ProcessSnapshot;
  await expect(f.observe(f.site,mode === "final" ? {session:undefined} : {})).rejects.toThrow();
});

test("production adoption authenticates inputs and requires the active roster fence", async () => {
  const f = adoptionFixture(), dir = join(f.site.root,"roam");
  mkdirSync(dir,{mode:0o700}); writeFileSync(join(dir,"config.json"),"{}",{mode:0o600});
  f.input.generation = 0;
  source.bound.mockReturnValue({pid:11,birth:"new-birth",session:f.row.home.sessionId,tokenSha256:"b".repeat(64),
    permit:{run:f.restart.run,action:f.restart.launch.from.action,generation:0,session:f.row.home.sessionId}});
  const bytes = Buffer.from(canonicalJson(f.input)), digest = createHash("sha256").update(bytes).digest("hex");
  const inputs = artifactPath(f.site,f.q.run,f.q.action,"inputs","inputs.json");
  mkdirSync(join(f.site.runDir,f.q.run,f.q.action,"inputs"),{recursive:true,mode:0o700}); writeFileSync(inputs,bytes,{mode:0o600});
  mkdirSync(join(f.site.runDir,f.q.run,f.q.action,`observe-${f.q.nonce.replaceAll("-","")}`),{recursive:true,mode:0o700});
  const q = {...f.q,inputsSha256:digest};
  await expect(adoptionProvider.observe(f.site,q,q.nonce)).rejects.toThrow();
  await setAdmission(f.site.root,q.run,"roster");
  await expect(adoptionProvider.observe(f.site,{...q,inputsSha256:"0".repeat(64)},q.nonce)).rejects.toThrow();
  await expect(adoptionProvider.observe(f.site,q,q.nonce)).resolves.toMatchObject({facts:{generation:0}});
});

test("per-session adoption permits other roster sessions to remain stopped", async () => {
  const f = adoptionFixture(), other = addSecond(f,false);
  await expect(f.observe()).resolves.toMatchObject({facts:{homes:[{sessionId:f.row.home.sessionId,owner:{pid:11,birth:"new-birth"}},{sessionId:other.row.home.sessionId,owner:null}]}});
});

test("per-session adoption refuses another roster session's unexpected owner", async () => {
  const f = adoptionFixture(); addSecond(f,true);
  await expect(f.observe()).rejects.toThrow();
});

test("per-session adoption rechecks every previously adopted launch", async () => {
  const f = adoptionFixture(), other = addSecond(f,true);
  f.input.adopted.push({session:other.row.home.sessionId,pid:22,birth:"other-new",launch:other.reference});
  await expect(f.observe()).resolves.toBeDefined();
  other.launch.argv[other.launch.argv.indexOf("--thinking")+1] = "low"; other.writeLaunch();
  await expect(f.observe()).rejects.toThrow();
});

test("a final site check rejects even one stopped saved session", async () => {
  const f = adoptionFixture(); addSecond(f,false);
  f.input.mode = "final"; f.input.adopted.push({session:f.row.home.sessionId,pid:11,birth:"new-birth",launch:f.restart.launch}); f.input.launch = null;
  await expect(f.observe(f.site,{session:undefined})).rejects.toThrow();
});

test("final site adoption verifies every successor's launch artifact", async () => {
  const f = adoptionFixture(), other = addSecond(f,true);
  f.input.mode = "final"; f.input.adopted.push({session:f.row.home.sessionId,pid:11,birth:"new-birth",launch:f.restart.launch},{session:other.row.home.sessionId,pid:22,birth:"other-new",launch:other.reference}); f.input.launch = null;
  await expect(f.observe(f.site,{session:undefined})).resolves.toMatchObject({facts:{homes:[{sessionId:f.row.home.sessionId,owner:{pid:11,birth:"new-birth"}},{sessionId:other.row.home.sessionId,owner:{pid:22,birth:"other-new"}}]}});
  other.launch.argv[other.launch.argv.indexOf("--model")+1] = "physical"; other.writeLaunch();
  await expect(f.observe(f.site,{session:undefined})).rejects.toThrow();
});

test("migration adoption holds on any post-restart unknown", async () => {
  const f = adoptionFixture(); f.input.strictness = "migration";
  f.snapshot.unknown = 1; f.snapshot.unknownWriters.push({kind:"inventory-incomplete"});
  await expect(f.observe()).rejects.toThrow();
});

test("adoption reads the referenced launch and holds on changed explicit flags", async () => {
  const f = adoptionFixture();
  const result = await f.observe();
  expect(result).toMatchObject({facts:{homes:[{sessionId:f.row.home.sessionId,owner:{pid:11,birth:"new-birth"}}]}});
  expect(result.facts.selectionSha256).toBe(createHash("sha256").update(canonicalJson({session:f.row.home.sessionId,provider:f.row.provider,model:f.row.model,thinking:f.row.thinking})).digest("hex"));
  f.launch.argv[f.launch.argv.indexOf("--model")+1] = "physical"; f.writeLaunch();
  await expect(f.observe()).rejects.toThrow();
});

test("a missing hub controller holds without stopping healthy peers", async () => {
  const f = adoptionFixture(), hub = {...f.site,role:"hub" as const}; let stoppedPeers = 0;
  const result = await f.observe(hub).then(() => "continue",() => "hold");
  if (result === "continue") stoppedPeers++;
  expect(result).toBe("hold"); expect(stoppedPeers).toBe(0);
});

test("the controller cannot adopt before the other saved sessions", async () => {
  const f = adoptionFixture(), hub = {...f.site,role:"hub" as const};
  f.row.home.role = "controller";
  const other = structuredClone(f.row);
  other.home = {...other.home,sessionId:"00000000-0000-4000-8000-000000000009",owner:{pid:12,birth:"other-old"},role:"ordinary"};
  f.snapshot.absent.push({pid:12,birth:"other-old"});
  const bytes = Buffer.from(canonicalJson({sessions:[f.row,other],jobs:[],external:{name:"external.json",sha256:"d".repeat(64),bytes:0},writers:f.writers.artifact,busy:[]}));
  const ref = f.roster;
  replace(artifactPath(hub,ref.from.run,ref.from.action,ref.from.slot,ref.artifact.name),bytes);
  ref.artifact.bytes = bytes.length; ref.artifact.sha256 = createHash("sha256").update(bytes).digest("hex");
  await expect(f.observe(hub)).rejects.toThrow();
});

test("an unchanged broker from the pre-stop census cannot be adopted", async () => {
  const f = adoptionFixture();
  f.snapshot.auxiliaries[0] = {pid:50,birth:"old-broker",uid:f.row.uid,kind:"broker"};
  replace(join(f.site.agentDir,"intercom","broker-build.json"),Buffer.from(JSON.stringify({version:1,pid:50,birth:"old-broker",boot:"boot",sha256:"a".repeat(64)})));
  await expect(f.observe()).rejects.toThrow();
});

test("an empty-roster restart verifies a real empty census without a session", async () => {
  const f = adoptionFixture();
  const rosterBytes = Buffer.from(canonicalJson({sessions:[],jobs:[],external:{name:"external.json",sha256:"d".repeat(64),bytes:0},writers:f.writers.artifact,busy:[]}));
  replace(artifactPath(f.site,f.roster.from.run,f.roster.from.action,f.roster.from.slot,f.roster.artifact.name),rosterBytes);
  f.roster.artifact.bytes = rosterBytes.length; f.roster.artifact.sha256 = createHash("sha256").update(rosterBytes).digest("hex");
  f.snapshot.rows.length = 0; f.input.mode = "final"; f.input.launch = null;
  const q = {...f.q,step:"restart" as const,verb:"restart" as const,role:"act" as const,session:undefined,
    action:actionId(f.q.run,f.q.target,"restart",f.q.specSha256,f.q.ordinal)};
  delete q.session;
  mkdirSync(join(f.site.runDir,q.run,q.action,"act"),{recursive:true,mode:0o700});
  const result = await f.provider.act(f.site,q);
  expect(JSON.parse(readFileSync(artifactPath(f.site,q.run,q.action,"act","claim.json"),"utf8"))).toMatchObject({step:"restart",homes:[]});
  expect(result.artifacts.map(item => item.name)).toEqual(["adoption-census.json"]);
});

test("an empty-roster restart refuses a saved session", async () => {
  const f = adoptionFixture(); f.input.mode = "final"; f.input.launch = null;
  const q = {...f.q,step:"restart" as const,verb:"restart" as const,role:"act" as const,session:undefined,
    action:actionId(f.q.run,f.q.target,"restart",f.q.specSha256,f.q.ordinal)};
  delete q.session;
  await expect(f.provider.act(f.site,q)).rejects.toThrow();
});

test("adoption act returns its census result artifact", async () => {
  const f = adoptionFixture();
  mkdirSync(join(f.site.runDir,f.q.run,f.q.action,"act"),{recursive:true,mode:0o700});
  const result = await f.provider.act(f.site,{...f.q,role:"act"});
  const file = artifactPath(f.site,f.q.run,f.q.action,"act","adoption-census.json"), bytes = readFileSync(file);
  expect(result.name).toBe("claim.json");
  expect(result.artifacts).toEqual([{name:"adoption-census.json",sha256:createHash("sha256").update(bytes).digest("hex"),bytes:bytes.length}]);
});

test("compatible adoption records an unknown non-roster process without blocking", async () => {
  const f = adoptionFixture();
  f.snapshot.unknown = 1; f.snapshot.unknownWriters.push({kind:"inventory-incomplete"});
  const extra = structuredClone(f.live); extra.presence.sessionId = "00000000-0000-4000-8000-000000000009";
  extra.presence.pid = 44; extra.presence.startIdentity = "unrelated-birth"; extra.process.pid = 44; extra.process.birth = "unrelated-birth";
  f.snapshot.rows.push(extra);
  const result = await f.observe();
  expect(f.calls).toEqual(["compatible","compatible"]);
  const evidenceBytes = readFileSync(f.lastCensusPath);
  expect(result.artifacts).toEqual([{name:"adoption-census.json",sha256:createHash("sha256").update(evidenceBytes).digest("hex"),bytes:evidenceBytes.length}]);
  const evidence = JSON.parse(evidenceBytes.toString("utf8"));
  expect(evidence).toMatchObject({strictness:"compatible",census:"compatible",unknown:2});
  expect(evidence.unknownWriters).toContainEqual({kind:"inventory-incomplete"});
  expect(evidence.extraOwners).toContainEqual({session:extra.presence.sessionId,pid:extra.presence.pid,birth:extra.presence.startIdentity});
});

test("adoption reports a placement mismatch in either census sample", async () => {
  const f = adoptionFixture();
  Object.assign(f.row,{placement:{space:'space-1',tab:'tab-2'}});
  Object.assign(f.live.terminal,{placement:{space:'space-1',tab:'tab-2'}});
  const bytes = Buffer.from(canonicalJson({sessions:[f.row],jobs:[],external:{name:'external.json',sha256:'d'.repeat(64),bytes:0},writers:f.writers.artifact,busy:[]}));
  replace(artifactPath(f.site,f.roster.from.run,f.roster.from.action,f.roster.from.slot,f.roster.artifact.name),bytes);
  f.roster.artifact.bytes = bytes.length; f.roster.artifact.sha256 = createHash('sha256').update(bytes).digest('hex');
  await expect(f.observe()).resolves.toBeDefined();
  Object.assign(f.live.terminal,{placement:{space:'space-1',tab:null}});
  await expect(f.observe()).rejects.toThrow('placement-mismatch');
  Object.assign(f.live.terminal,{placement:{space:'space-1',tab:'tab-2'}});
  let calls = 0;
  f.ports.census = async () => {
    calls++;
    const sample = structuredClone(f.snapshot);
    if (calls === 2) Object.assign(sample.rows[0].terminal,{placement:{space:'space-1',tab:'wrong'}});
    return sample as unknown as import('../deploy-processes').ProcessSnapshot;
  };
  await expect(f.observe()).rejects.toThrow('placement-mismatch');
});

test("adoption rejects two live owners for a saved session", async () => {
  const f = adoptionFixture(); f.snapshot.rows.push(structuredClone(f.live));
  await expect(f.observe()).rejects.toThrow();
});

test("adoption holds if the successor changes during verification", async () => {
  const f = adoptionFixture(); let calls = 0;
  f.ports.census = async () => {
    calls++;
    if (calls === 2) f.live.process.birth = "changed-after-check";
    return f.snapshot as unknown as import("../deploy-processes").ProcessSnapshot;
  };
  await expect(f.observe()).rejects.toThrow();
  expect(calls).toBe(2);
});

test("compatible adoption refuses an unresolved saved-session lock", async () => {
  const f = adoptionFixture();
  f.snapshot.unknown = 1; f.snapshot.unknownWriters.push({kind:"lock",session:f.row.home.sessionId,pid:77,birth:"other-owner"});
  await expect(f.observe()).rejects.toThrow();
});

test("adoption rejects a missing saved owner", async () => {
  const f = adoptionFixture(); f.snapshot.rows.length = 0;
  await expect(f.observe()).rejects.toThrow();
});

test("adoption holds when the actual launch artifact is absent", async () => {
  const {site,row,build,restart} = fixture();
  const check = checkAdoption as (...args: unknown[]) => ReturnType<typeof checkAdoption>;
  expect(await check(site,row,build,{...restart,launch:null})).toEqual({ok:false,reason:"owner-drift"});
});

test("adoption accepts Herdr's wrapper while checking the explicit Pi flags", async () => {
  const {site,row,build,restart,launch,writeLaunch} = fixture();
  const argv = exactLaunchArgv("/bin/sh",restart.pi,row.file,{soft:65536,hard:65536},
    {globalRoot:site.root,agentDirectory:site.agentDir,handoffFile:launchHandoffPath(join(site.root,"herdr"),launch.action)},
    {provider:row.provider,model:row.model,thinking:row.thinking});
  launch.argv.splice(0,launch.argv.length,...argv);
  writeLaunch();
  expect(await checkAdoption(site,row,build,restart)).toEqual({ok:true});
  launch.argv[launch.argv.length-1] = "low"; writeLaunch();
  expect(await checkAdoption(site,row,build,restart)).toEqual({ok:false,reason:"owner-drift"});
});

test("adoption refuses a modified restart wrapper even when Pi flags match", async () => {
  const {site,row,build,restart,launch,writeLaunch} = fixture();
  const argv = exactLaunchArgv("/bin/sh",restart.pi,row.file,{soft:65536,hard:65536},
    {globalRoot:site.root,agentDirectory:site.agentDir,handoffFile:launchHandoffPath(join(site.root,"herdr"),launch.action)},
    {provider:row.provider,model:row.model,thinking:row.thinking});
  launch.argv.splice(0,launch.argv.length,...argv);
  launch.argv[2] = "unexpected wrapper"; writeLaunch();
  expect(await checkAdoption(site,row,build,restart)).toEqual({ok:false,reason:"owner-drift"});
});

test("adoption accepts the saved live selection when the transcript has no selection records", async () => {
  const {site,row,build,restart} = fixture();
  const rows = [{type:"session",version:3,id:row.home.sessionId,timestamp:"2026-01-01T00:00:00.000Z",cwd:row.cwd},
    {type:"message",id:"leaf",parentId:null,timestamp:"2026-01-01T00:00:03.000Z",message:{role:"assistant",provider:"physical",model:"physical",content:[],timestamp:1}}];
  replace(row.file,Buffer.from(rows.map(value=>JSON.stringify(value)).join("\n")+"\n"));
  expect(await checkAdoption(site,row,build,restart)).toEqual({ok:true});
});

test("restart flags must match the saved provider, router and thinking", async () => {
  const {site,row,build,restart,launch,writeLaunch} = fixture();
  launch.argv[launch.argv.indexOf("--model")+1] = "physical"; writeLaunch();
  expect(await checkAdoption(site,row,build,restart)).toEqual({ok:false,reason:"owner-drift"});
});

test.each([
  ["provider", "other"], ["model", "physical"], ["thinking", "low"],
] as const)("live %s must match the pinned branch and restart", async (key, value) => {
  const {site,row,build,live,restart} = fixture();
  live.presence.selection[key] = value;
  expect(await checkAdoption(site,row,build,restart)).toEqual({ok:false,reason:"owner-drift"});
});

test("adoption refuses a legacy record with no captured placement evidence", async () => {
  const {site,row,build,restart} = fixture();
  const {placement:_,...legacy} = row;
  expect(await checkAdoption(site,legacy,build,restart)).toEqual({ok:false,reason:'placement-unverified'});
});

test("adoption requires the saved space and tab labels on the successor", async () => {
  const {site,row,build,live,restart} = fixture();
  const placed = {...row,placement:{space:'space-1',tab:'tab-2'}};
  Object.assign(live.terminal,{placement:{space:'space-1',tab:'tab-2'}});
  expect(await checkAdoption(site,placed,build,restart)).toEqual({ok:true});
  Object.assign(live.terminal,{placement:{space:'space-1',tab:null}});
  expect(await checkAdoption(site,placed,build,restart)).toEqual({ok:false,reason:'placement-mismatch'});
  Object.assign(live.terminal,{placement:{space:'space-1',tab:'tab-3'}});
  expect(await checkAdoption(site,placed,build,restart)).toEqual({ok:false,reason:'placement-mismatch'});
});

test("adoption accepts an originally unplaced session", async () => {
  const {site,row,build,live,restart} = fixture();
  Object.assign(live.terminal,{placement:{space:null,tab:null}});
  expect(await checkAdoption(site,{...row,placement:{space:null,tab:null}},build,restart)).toEqual({ok:true});
});

test("a successor in a different working directory cannot be adopted", async () => {
  const {site,row,build,live,restart} = fixture();
  live.terminal.cwd = "/different";
  expect(await checkAdoption(site,row,build,restart)).toEqual({ok:false,reason:"owner-drift"});
});

test("a successor in a different terminal address cannot be adopted", async () => {
  const {site,row,build,live,restart} = fixture();
  live.terminal.address = "core:other";
  expect(await checkAdoption(site,row,build,restart)).toEqual({ok:false,reason:"owner-drift"});
});

test("a grant bound to a different process cannot authorize adoption", async () => {
  const {site,row,build,restart} = fixture();
  const check = checkAdoption as (...args: unknown[]) => ReturnType<typeof checkAdoption>;
  source.bound.mockReturnValue({pid:99,birth:"another",session:row.home.sessionId,tokenSha256:"b".repeat(64),
    permit:{run:restart.run,action:restart.launch.from.action,generation:4,session:row.home.sessionId}});
  expect(await check(site,row,build,restart)).toEqual({ok:false,reason:"owner-drift"});
});

test("a live broker must report the approved loaded bundle digest", async () => {
  const {site,row,build,restart} = fixture();
  const check = checkAdoption as (...args: unknown[]) => ReturnType<typeof checkAdoption>;
  expect(await check(site,row,build,{...restart,brokerSha256:"b".repeat(64)})).toEqual({ok:false,reason:"build-mismatch"});
});

test("an old broker surviving its Pi prevents adoption", async () => {
  const {site,row,build,snapshot,restart} = fixture();
  const check = checkAdoption as (...args: unknown[]) => ReturnType<typeof checkAdoption>;
  const auxiliaries = snapshot.auxiliaries as {pid:number;birth:string;uid:number;kind:string}[];
  auxiliaries.push({pid:50,birth:"old-broker",uid:row.uid,kind:"broker"});
  const evidence = {...restart, previousBrokers:[{pid:50,birth:"old-broker"}]};
  expect(await check(site,row,build,evidence)).toEqual({ok:false,reason:"owner-drift"});
});

test("same commit is not the same build, even with a reused PID", async () => {
  const {site,row,build,live,restart} = fixture();
  expect(await checkAdoption(site,row,build,restart)).toEqual({ok:true});
  live.presence.build.builtAt = "2026-01-01T00:00:00.000Z";
  expect(await checkAdoption(site,row,build,restart)).toEqual({ok:false,reason:"build-mismatch"});
});

test('a v15 receipt cannot stand in for duplicate v14 listeners during adoption',async()=>{
  const {site,row,build,restart,snapshot}=fixture();
  const {brokerSha256:_,...rest}=restart;
  const legacy={...rest,legacyBroker:{packageDir:site.root,treeSha256:'a'.repeat(64),after:1}};
  snapshot.auxiliaries.push({...snapshot.auxiliaries[0],pid:52});
  expect(await checkAdoption(site,row,build,legacy,'final')).toEqual({ok:false,reason:'v14-broker-duplicate'});
  snapshot.auxiliaries.pop();
  expect(await checkAdoption(site,row,build,restart,'final')).toEqual({ok:true});
});
