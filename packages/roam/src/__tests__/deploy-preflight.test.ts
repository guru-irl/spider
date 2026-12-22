import { piSessionId } from "./deploy-session-fixture";
import { helperPins } from "./deploy-helper-fixture";
import { inertNotice } from "../deploy-legacy-shim";
import * as launch from "../preflight-launch";
import * as manager from "../maintenance-jobs";
import * as launchd from "../launchd";
import * as supervisor from "../relocate/service-install";
import * as owner from "../deploy-owner";
import * as moves from "../pending-moves";
import * as snapshots from "../diagnostic-snapshot";
import * as policy from "../relocate/move-policy";
import * as controls from "../deploy-inhibit";
import * as roster from "../deploy-roster";
import * as actions from "../deploy-action";
import { parseConfig } from "../config";
import { SCHEMA_VERSION } from "@spider/db-core";
import { chmodSync, readFileSync, mkdtempSync, mkdirSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { vi, onTestFinished } from "vitest";
import { runPreflight, type PreflightPorts } from "../preflight";
import { probeTransfer } from "../preflight-transfer";
import { createHash } from "node:crypto";
import { expect, test } from "vitest";
import { deployFakes, fixtureBuild } from "./deploy-fakes";
import { actionId, artifactPath, encodeRequest, canonicalJson, type Request, type Site } from "../deploy-wire";
import { workerPins, type FleetRun, type FleetSpec } from "../fleet-record";
import { nextActions } from "../fleet-order";
import { refreshingPreconditions, transferSpace, preflightProvider, recordReadiness, preconditions, verifyStage, checkBoxTools, checkCompatibility, checkSpace, collectPreconditions, requireInactiveSupervisor, serviceNode, type SiteReadiness } from "../deploy-preflight";

vi.mock("@spider/herdr/jobs/handoff",async original=>({...await original<typeof import("@spider/herdr/jobs/handoff")>(),processStartIdentity:()=>"fixture"}));
vi.mock("@spider/herdr/sessions/id-lock",async original=>({...await original<typeof import("@spider/herdr/sessions/id-lock")>(),localBootId:async()=>"boot"}));
const hash = (value:string) => createHash("sha256").update(value).digest("hex");
const digest = hash("archive"), id = "10000000-0000-4000-8000-000000000000";
const now = 300000, machines = Array.from({length:8},(_,i)=>`00000000-0000-4000-8000-00000000000${i}`);
function cohort() {
  const spec:FleetSpec = {version:2,run:id,hub:machines[0],machines,homes:[],readyAt:1000,drainBudgetMs:120000,
    archiveSha256:digest,releaseSha256:digest,build:fixtureBuild,runtime:"node",schema:14,rosterSha256:digest,authoritySha256:digest,
    scopeSha256:digest,settings:Object.fromEntries(machines.map(m=>[m,digest])),...workerPins(id,Object.fromEntries(machines.map(m=>[m,hash(m === machines[0] ? "darwin" : "linux")])))};
  const specSha256 = hash(canonicalJson(spec));
  const run:FleetRun = {spec,specSha256,directory:"/synthetic",revision:32,deadline:601000,lastAt:now-5,sleepMs:0,unknownMs:0,outcome:"active",
    targets:machines.map(target=>({target,next:"pause",history:(["preflight","stage"] as const).map((step,ordinal)=>{
      const intent = {target,step,action:actionId(id,target,step,specSha256,ordinal)};
      return {intent,ordinal,nonce:id,revision:ordinal+1,intentAt:now-20,resultAt:now-10,result:{...intent,kind:"success",digest:hash(target)}};
    })})),next:machines.map(()=>"pause")};
  const proofs = new Map(machines.map(machine=>[machine,{machine,specSha256,workerSha256:spec.workers[machine],at:now,revision:run.revision,
    settingsSha256:digest,authoritySha256:digest,scopeSha256:digest,stage:{at:now-12,digest:hash(machine),expiresAt:now+30},homes:[],busy:[],
    compatible:true,reserved:true,inhibited:true,routerHandoff:true,reloadDrain:true} satisfies SiteReadiness]));
  return {run,proofs,async plan(){
    const p = await collectPreconditions(run,now,async machine=>proofs.get(machine));
    return p.compatibility.ok ? nextActions(run,p.census.homes,now).filter(action=>p.sites.has(action.target)) : [];
  }};
}

test("one missing peer holds all eight",async()=>{
  const f = cohort();
  expect(await f.plan()).toHaveLength(7);
  f.proofs.delete(machines[7]);
  const stops = await f.plan();
  expect(stops).toEqual([]);
});

test("a late stale stage cannot open the gate; a fresh attempt keeps original readiness",async()=>{
  const f = cohort(), last = f.proofs.get(machines[7])!;
  last.stage.expiresAt = now;
  expect(await f.plan()).toEqual([]);
  last.stage = {...last.stage,at:now,expiresAt:now+100};
  expect(await f.plan()).toHaveLength(7);
  expect(f.run.spec.readyAt).toBe(1000);
  last.stage.digest = hash("not this site");
  expect(await f.plan()).toEqual([]);
});

const peer = {machineId:machines[1],alias:"peer",node:"/node",pi:"/pi",cli:"/cli",core:"/hc",globalRoot:"/root"};
test.each([["8.23",true,false],["8.24",false,false],["8.24",true,true],["9.1",true,true],["8.9",true,false]] as const)("sync %s, dd support %s",async(version,dd,ok)=>{
  const f = deployFakes(), commands:string[][] = [];
  f.route.runShort = async (_,args)=>{
    commands.push([...args]);
    if (args[1] === "--help") return {exit:0,signal:null,stdout:Buffer.from("  excl    exclusive creation\n")};
    const sync = args[0] === "/bin/sync";
    return {exit:sync || dd ? 0 : 1,signal:null,stdout:Buffer.from(sync ? `sync (GNU coreutils) ${version}\n` : "")};
  };
  if (ok) {
    await checkBoxTools(f.route,peer);
    expect(commands.flat()).toEqual(expect.arrayContaining(["--version","--help","iflag=skip_bytes,count_bytes","oflag=append","conv=notrunc"]));
  } else await expect(checkBoxTools(f.route,peer)).rejects.toThrow();
});

test("a short volume cannot borrow space from another or spend its safety floor twice",()=>{
  const first = {device:"first",free:100,bytes:40,floor:10};
  expect(()=>checkSpace([first,{...first,device:"other",free:49}])).toThrow("space-unavailable");
  expect(()=>checkSpace([first,{...first,bytes:51}])).toThrow("space-unavailable");
  checkSpace([first,{...first,bytes:50}]);
});

test("missing service Node never uses the job executable as a fallback",()=>{
  expect(()=>serviceNode("/synthetic/missing",process.execPath)).toThrow("node-unavailable");
});

const live = "SPIDER_BUILD_ID=1234567@2026-01-01T00:00:00.000Z v1.2.2\nSPIDER_BUILD_COMMIT=1234567890123456789012345678901234567890";
const candidate = fixtureBuild.join("\n"), cli = hash("cli");
const compatibility = [{hub:live,box:candidate,hubCliSha256:cli,boxCliSha256:digest,result:"pass" as const},
  {hub:candidate,box:live,hubCliSha256:digest,boxCliSha256:cli,result:"pass" as const}];
test.each(["schema","unknown build","pending move","one direction","abi","pi","loader","successor"])("compatibility holds on %s",reason=>{
  const facts = {schema:14,activeBuild:live,activeSha256:cli,pendingMoves:0,abi:"127",pi:"1.0.0",markerAware:true,successor:false};
  const wanted = {schema:14,build:candidate,cliSha256:digest,abi:"127",pi:"1.0.0",compatibility};
  checkCompatibility(facts,wanted);
  if (reason === "schema") facts.schema++;
  if (reason === "unknown build") facts.activeBuild = "unknown";
  if (reason === "pending move") facts.pendingMoves++;
  if (reason === "one direction") wanted.compatibility = compatibility.slice(1);
  if (reason === "abi") facts.abi = "128";
  if (reason === "pi") facts.pi = "1.0.1";
  if (reason === "loader") facts.markerAware = false;
  if (reason === "successor") facts.successor = true;
  expect(()=>checkCompatibility(facts,wanted)).toThrow();
});

test("reactivation after inhibition prevents publication",async()=>{
  const f = deployFakes(), job = {mode:"supervisor" as const,label:"supervisor",definitionSha256:digest,node:"/node",path:"/bin"};
  const read = async()=>[f.manager.active ? {...job,active:true as const,pid:31,birth:"start"} : {...job,active:false as const,pid:null,birth:null}];
  f.manager.active=false;
  await requireInactiveSupervisor(f.site,read);
  f.manager.active=true;
  await expect(requireInactiveSupervisor(f.site,read)).rejects.toThrow();
});

function probeFixture() {
  const f = deployFakes(), root = mkdtempSync(join(realpathSync(tmpdir()),"preflight-"));
  onTestFinished(()=>rmSync(root,{recursive:true,force:true}));
  const machine = machines[0], dir = join(root,"roam/preflight",id,machine);
  mkdirSync(dir,{recursive:true,mode:0o700});
  const request = join(dir,"request.json"), archivePath = join(root,"package.tgz");
  const remote = {...peer,machineId:f.site.machine};
  writeFileSync(join(root,"roam/config.json"),JSON.stringify({enabled:true,role:"hub",machineId:machine,hubMachineId:machine,peers:[remote],coreUnit:"core"}),{mode:0o600});
  writeFileSync(request,JSON.stringify({version:1,run:id,release:{path:archivePath,sha256:digest}}),{mode:0o600});
  const stage = {node:"/node",activeCli:"/cli",stageDir:root,depsRoot:join(root,"node_modules"),role:"hub" as const,archivePath,archiveSha256:digest,
    expectedFiles:[{path:"main",sha256:digest}],expectedDeps:[{path:"vec",size:1,sha256:digest}],deployPin:{nodeVersion:"22.19.0",abi:"127",nodeSha256:digest,activeSha256:cli}};
  const events:string[] = [], out:string[] = [];
  const ports:PreflightPorts = {
    root, now:()=>now,window:async()=>({observedAt:now,expiresAt:now+120000,releaseSha256:digest}),
    launchInputs:async()=>({service:{...stage,path:"/service"},detached:{...stage,path:"/detached"}}),
    observeJobs:async()=>[{mode:"hub",label:"hub",active:false,pid:null,birth:null,definitionSha256:digest,node:"/node",path:"/service"}],
    launch:async input=>{events.push(input.path);return {ok:true,files:stage.expectedFiles,deps:stage.expectedDeps};},
    reserve:async()=>({route:await f.route.probe(),scratchRoot:"/root/roam/preflight",settle:async()=>{events.push("settled");}}),
    transfer:probeTransfer,confirmAbsent:async (_,path)=>{events.push("checked");return f.remote.has(path)?{ok:false,reason:"present"}:{ok:true};}
  };
  return {ports,events,out,run:()=>runPreflight(["--request",request],{out:s=>out.push(s),err:s=>out.push(s)},ports)};
}
test("the inactive service path and detached path both run before transfer",async()=>{
  const f = probeFixture();
  expect(await f.run(),f.out.join()).toBe(0);
  expect(f.events).toEqual(["/service","/detached","settled","checked"]);
  expect(await f.run()).toBe(1);
  expect(f.events).toEqual(["/service","/detached","settled","checked"]);
});
test("vector failure on an inactive service never produces a proof",async()=>{
  const f = probeFixture(), original = f.ports.launch;
  f.ports.launch = input=>input.path === "/service" ? Promise.resolve({ok:false,reason:"vector"}) : original(input);
  expect(await f.run()).toBe(1);
  expect(f.out.join()).toContain("vector");
});
test("interrupted nonce cleanup holds even after route settlement",async()=>{
  const f = probeFixture();
  f.ports.confirmAbsent = async()=>({ok:false,reason:"unavailable"});
  expect(await f.run()).toBe(1);
  expect(f.events).toContain("settled");
  expect(f.out.join()).toContain("cleanup-unproved");
});


test("the private status snapshot retains busy ages, and newer checks cannot be replaced",async()=>{
  const {run,proofs} = cohort();
  run.directory = mkdtempSync(join(realpathSync(tmpdir()),"site-checks-"));
  onTestFinished(()=>rmSync(run.directory,{recursive:true,force:true}));
  const row = {...proofs.get(machines[1])!,busy:[{session:piSessionId(),kind:"turn" as const,ageMs:321}]};
  recordReadiness(run,row);
  expect(()=>recordReadiness(run,{...row,busy:[]})).toThrow();
  const file = join(run.directory,"checks",String(run.revision),row.machine,`${now}.json`);
  expect(JSON.parse(readFileSync(file,"utf8")).busy).toEqual(row.busy);
  expect((await preconditions(run,now)).compatibility.ok).toBe(false);
});

function stageFixture() {
  const f = deployFakes(), root = mkdtempSync(join(realpathSync(tmpdir()),"probe-stage-"));
  let protectedMeta = "";
  onTestFinished(()=>{vi.restoreAllMocks();if(protectedMeta) chmodSync(protectedMeta,0o700);rmSync(root,{recursive:true,force:true});});
  const hub = process.platform === "darwin", machine = hub ? machines[0] : f.site.machine;
  const site:Site = {root,machine,agentDir:join(root,"agent"),role:hub?"hub":"box",runDir:join(root,"roam/deploy/runs")};
  const save = (path:string,data:string,mode=0o600)=>{
    mkdirSync(dirname(path),{recursive:true,mode:0o700});
    writeFileSync(path,data,{mode,flag:"wx"});
  };
  const config = {enabled:true,role:site.role,machineId:machine,hubMachineId:machines[0],peers:[],coreUnit:"core"};
  save(join(root,"roam/config.json"),canonicalJson(config));
  save(join(root,"roam/machine.json"),canonicalJson({machineId:machine}));
  save(join(root,"spider.db"),"fixture");
  save(join(site.agentDir,"settings.json"),"{}");
  const previous = hash("previous"), release = join(root,"runtime/spider-releases",previous);
  const active = hub ? join(root,"active") : join(release,"node_modules/@guru-irl/spider"), activeCli = join(active,"dist/roam/cli.mjs"), loader = join(active,"loader");
  save(activeCli,"cli");save(loader,"loader");
  save(join(active,"dist/extension.js"),live.split("\n").map(line=>`// ${line}\n`).join(""));
  save(join(active,"dist/extension.js.ready"),live.split("\n")[0]);
  save(join(active,"npm-shrinkwrap.json"),"lock");
  const oldFiles = ["dist/extension.js","dist/extension.js.ready","dist/roam/cli.mjs","loader","npm-shrinkwrap.json"].map(path=>{
    const bytes=readFileSync(join(active,path));return {path,size:bytes.length,sha256:createHash("sha256").update(bytes).digest("hex"),exec:false};
  });
  const manifest=JSON.stringify({version:1,archiveSha256:previous,lockSha256:hash("lock"),entries:oldFiles}), manifestSha256=hash(manifest);
  const platforms=JSON.stringify({version:1,archiveSha256:previous,manifestSha256,lockSha256:hash("lock"),platforms:[{os:hub?"darwin":"linux",arch:process.arch,archiveSha256:previous,lockSha256:hash("lock"),inventorySha256:hash("[]"),inventory:[]}]});
  const record=canonicalJson({version:1,run:id,archiveSha256:previous,manifestSha256,manifest,platformsSha256:hash(platforms),platforms,approvalSha256:digest});
  protectedMeta=join(hub?active:release,".spider-deploy"); save(join(protectedMeta,"published.json"),record,0o400); chmodSync(protectedMeta,0o500);
  if (hub) {
    save(join(site.agentDir,"extensions/spider.ts"),`// spider STABLE shim, generated from scripts/extension-shim.mjs.\n  const bundle = ${JSON.stringify(join(active,"dist/extension.js"))};\n`,0o644);
    save(join(root,"roam/deploy",`published-${machine.slice(0,8)}.json`),canonicalJson({version:1,machine,packageDir:active,archiveSha256:previous,manifestSha256,recordSha256:hash(record)}));
  } else save(join(root,"roam/active-release.json"),JSON.stringify(active));
  const directory = join(root,"roam/deploy/staged",digest), pkg = join(directory,"package");
  const files = ["dist/roam/cli.mjs","node_modules/better-sqlite3/db.node","node_modules/sqlite-vec/vec.so","npm-shrinkwrap.json"].map(path=>{
    save(join(pkg,path),"archive"); return {path,size:7,sha256:digest,exec:false};
  });
  const native = files.slice(1,3).map(row=>({...row,version:"1.0.0"}));
  const nodeSha256 = createHash("sha256").update(readFileSync(process.execPath)).digest("hex");
  const platform = {os:process.platform,arch:process.arch,node:process.versions.node,abi:process.versions.modules,nodeSha256,
    archiveSha256:digest,lockSha256:digest,bytes:1,sha256:digest,inventorySha256:digest,native,inventory:native};
  const tree = canonicalJson({version:1,archiveSha256:digest,releaseSha256:digest,platform,files}), workerSha256 = hash(tree);
  const all = hub ? [machine] : [machines[0],machine], rosterPins = Object.fromEntries(all.map(m=>[m,hash("[]")]));
  const spec:FleetSpec = {...cohort().run.spec, ...workerPins(id,Object.fromEntries(all.map(m=>[m,workerSha256]))),
    machines:all,settings:Object.fromEntries(all.map(m=>[m,hash("{}")])) ,rosterSha256:hash(canonicalJson(rosterPins)),schema:SCHEMA_VERSION};
  const origin = spec.bootstrap[machine];
  save(artifactPath(site,id,origin.action,"in","tree.json"),tree);
  const route = {coreId:"local",socket:"/socket"};
  const inputs = canonicalJson({activeCli,archivePath:join(directory,"package.tgz"),activeSha256:cli,pi:"1.0.0",loader,loaderSha256:hash("loader"),
    route,peerCores:hub?{}:{[machine]:"local"},policySha256:digest,configSha256:hash(canonicalJson(parseConfig(config))),
    roster:rosterPins,compatibility,successor:false});
  const encoded = canonicalJson(spec), specSha256 = hash(encoded);
  const action = actionId(id,machine,"stage",specSha256,1);
  const q:Request = {version:1,run:id,target:machine,action,parent:id,ordinal:1,revision:2,intentAt:Date.now()-1000,step:"stage",verb:"stage",role:"act",
    nonce:machines[3],specSha256,workerSha256,inputsSha256:hash(inputs),input:{name:"spec.json",sha256:specSha256,bytes:Buffer.byteLength(encoded)}};
  const path = (slot:string,name:string)=>artifactPath(site,id,action,slot,name);
  save(path("in","spec.json"),encoded);save(path("act","request.json"),encodeRequest(q).toString());save(path("inputs","inputs.json"),inputs);
  const read:Request = {...q,role:"observe",nonce:machines[4]};
  mkdirSync(dirname(path(`observe-${read.nonce.replaceAll("-","")}`,"roster.json")),{mode:0o700});
  const pi = join(root,"pi/dist/cli.js"), service = dirname(process.execPath);
  save(pi,"pi",0o700);save(join(root,"pi/package.json"),canonicalJson({name:"@earendil-works/pi-coding-agent",version:"1.0.0",bin:{pi:"dist/cli.js"}}));
  const text = hub ? `<key>PATH</key><string>${service}</string><key>SPIDER_ROAM_PI</key><string>${pi}</string>` : `Environment="PATH=${service}"\nEnvironment="SPIDER_ROAM_PI=${pi}"\n`;
  const job = {mode:hub?"hub-v0" as const:"supervisor-v0" as const,label:hub?launchd.hubServiceLabel(root,"v0"):"supervisor",definitionSha256:hash(text),node:process.execPath,path:"",active:false as const,pid:null,birth:null};
  vi.spyOn(manager,"createDeployManagerPorts").mockReturnValue({directory:root} as manager.ManagerCommandPorts);
  vi.spyOn(manager,"createManagerJobs").mockReturnValue({observeJobs:async()=>[job]} as unknown as ReturnType<typeof manager.createManagerJobs>);
  vi.spyOn(launchd,"hubServiceDefinition").mockReturnValue({text} as ReturnType<typeof launchd.hubServiceDefinition>);
  vi.spyOn(supervisor,"supervisorServiceDefinition").mockReturnValue({text,dev:1,ino:1});
  vi.spyOn(owner,"deployEnv").mockReturnValue({PATH:service});
  vi.spyOn(owner,"readRoute").mockResolvedValue(route);
  vi.spyOn(moves,"readPendingMoves").mockReturnValue([]);
  vi.spyOn(snapshots,"openDiagnosticSnapshot").mockReturnValue({pragma:()=>SCHEMA_VERSION,close:()=>{}} as unknown as ReturnType<typeof snapshots.openDiagnosticSnapshot>);
  vi.spyOn(policy,"readMovePolicy").mockReturnValue({sha256:digest,policy:{freeBytesFloor:1} as policy.MovePolicyV1});
  const external = {name:"external.json",sha256:hash("external"),bytes:8}, writers = {name:"writers.json",sha256:hash("writers"),bytes:7};
  vi.spyOn(controls,"restarters").mockImplementation(async (_site,_route,at)=>{
    save(artifactPath(site,at.run,at.action,at.slot,external.name),"external");return {...external,strictness:"compatible"};
  });
  vi.spyOn(roster,"captureRoster").mockImplementation(async (_site,_external,_from,at)=>{
    save(artifactPath(site,at.run,at.action,at.slot,writers.name),"writers");
    return {sessions:[],jobs:[job],external,writers,turns:[],busy:[{session:piSessionId(),kind:"turn",ageMs:345}],strictness:"compatible"};
  });
  save(path("act","started.json"),canonicalJson({pid:process.pid,birth:"fixture"}));
  const launchProbe = vi.spyOn(launch,"probeLaunch").mockImplementation(async input=>{
    expect(input.deployPin).toEqual({nodeSha256,nodeVersion:process.versions.node,abi:process.versions.modules,activeSha256:cli});
    expect(input.stageDir).toBe(pkg);
    expect(input.expectedFiles).toHaveLength(2);expect(input.expectedDeps).toHaveLength(2);
    return {ok:true,files:input.expectedFiles!.map(({path,sha256})=>({path,sha256})),deps:native.map(row=>({...row,path:row.path.slice(13)}))};
  });
  return {site,q,read,path,pkg,launchProbe,origin};
}
test("the spec action and bootstrap have separate inputs and independently verified results",async()=>{
  const {site,q,read,path,pkg,launchProbe,origin} = stageFixture();
  const claim = await actions.execute(site,q,preflightProvider);
  expect(claim.name).toBe("claim.json");
  expect(claim.artifacts.map(row=>row.name)).toEqual(expect.arrayContaining(["claim.json","roster.json","external.json","writers.json","proof.json","prior-tree.json"]));
  expect(JSON.parse(readFileSync(path("act","roster.json"),"utf8")).busy[0].ageMs).toBe(345);
  expect(JSON.parse(readFileSync(artifactPath(site,q.run,origin.action,"act","stage.json"),"utf8")).filesSha256).toBe(q.workerSha256);
  const observed = await preflightProvider.observe(site,read,read.nonce);
  expect(observed.facts).toMatchObject({settingsSha256:hash("{}"),archiveSha256:digest,workerSha256:q.workerSha256});
  expect(observed.digest).toBe(claim.sha256);
  expect(launchProbe).toHaveBeenCalledTimes(2);
  writeFileSync(join(pkg,"dist/roam/cli.mjs"),"changed");
  await expect(verifyStage(site,read)).rejects.toThrow();
  expect(launchProbe).toHaveBeenCalledTimes(2);
});

test.each([
  ["@earendil-works/pi-coding-agent",true],
  ["@mariozechner/pi-coding-agent",true],
  ["@earendil-works/pi-coding-agent\n",false],
  ["@earendil-works/pi-coding-agent/extra",false],
  ["@other/pi-coding-agent",false],
  [{toString:"@earendil-works/pi-coding-agent"},false],
])("preflight checks the exact installed Pi identity %s",async(name,accepted)=>{
  const {site,q,launchProbe} = stageFixture();
  const manifest = join(site.root,"pi/package.json"), replacement = `${manifest}.new`;
  writeFileSync(replacement,canonicalJson({name,version:"1.0.0",bin:{pi:"dist/cli.js"}}),{mode:0o600});
  renameSync(replacement,manifest);
  if (accepted) expect((await actions.execute(site,q,preflightProvider)).name).toBe("claim.json");
  else {
    await expect(actions.execute(site,q,preflightProvider)).rejects.toThrow("pi-unavailable");
    expect(launchProbe).not.toHaveBeenCalled();
  }
});

test("a pause intent without a result cannot bypass an expired sibling",async()=>{
  const f = cohort(), first = f.run.targets[1], peer = f.proofs.get(machines[7])!;
  const intent = {target:first.target,step:"pause" as const,action:actionId(id,first.target,"pause",f.run.specSha256,2)};
  first.history = [...first.history,{intent,ordinal:2,revision:32,nonce:id,intentAt:now,result:null}];
  first.next = "observe";
  peer.stage.expiresAt = now;
  expect(await f.plan()).toEqual([]);
});

test("a full publish volume stops the box before the first byte of transfer",async()=>{
  const f = deployFakes();
  const volumes:Record<string,string> = {[peer.globalRoot]:"ff:500:512",[peer.cli]:"bb:1:512"};
  f.route.runShort = async (_,argv)=>({exit:0,signal:null,stdout:Buffer.from(volumes[argv.at(-1)!]+"\n")});
  const amounts = {transfer:4096,unpacked:1024,floor:512};
  const check = ()=>transferSpace({...f.site,machine:peer.machineId,root:peer.globalRoot},peer.cli,amounts,{route:f.route,peer});
  await expect(check()).rejects.toThrow("space-unavailable");
  volumes[peer.cli] = "bb:3:512";
  expect(await check()).toBe(256000);
  volumes[peer.globalRoot] = "ff:12:512";
  await expect(check()).rejects.toThrow("space-unavailable");
  expect(f.remote.size).toBe(0);
});

test("a missing session in a fresh peer census still holds the entire first pause",async()=>{
  const f = cohort();
  f.run.spec.homes = [{sessionId:piSessionId(),machine:machines[7],role:"ordinary",epoch:2,owner:{pid:10,birth:"a"},build:"old"}];
  expect(await f.plan()).toEqual([]);
});
test("one site's expired stage cannot block another site's drain after pause",async()=>{
  const f = cohort(), first = f.run.targets[1];
  const intent = {target:first.target,step:"pause" as const,action:actionId(id,first.target,"pause",f.run.specSha256,2)};
  first.history = [...first.history,{intent,ordinal:2,revision:32,nonce:id,intentAt:now-1,resultAt:now,result:{...intent,kind:"success",digest}}];
  first.next = "stop";
  f.proofs.get(first.target)!.stage.expiresAt = now;
  f.proofs.delete(machines[7]);
  const p = await collectPreconditions(f.run,now,async m=>f.proofs.get(m));
  expect(p.compatibility.ok).toBe(true);
  expect(p.sites.has(first.target)).toBe(true);
  expect(p.sites.has(machines[7])).toBe(false);
});

test("expiry reserves new proof bytes only for the stale site before the first pause",async()=>{
  const {run,proofs} = cohort();
  run.directory = mkdtempSync(join(realpathSync(tmpdir()),"fresh-attempt-"));
  onTestFinished(()=>rmSync(run.directory,{recursive:true,force:true}));
  const last = proofs.get(machines[7])!;
  last.at = now-1;
  last.stage.expiresAt = now;
  for (const row of proofs.values()) recordReadiness(run,row);
  const attempts:string[] = [];
  const source = refreshingPreconditions(async (saved,machine)=>{
    expect(saved.spec.readyAt).toBe(1000);
    attempts.push(machine);
    return {...last,at:now,stage:{...last.stage,at:now,expiresAt:now+120000}};
  },()=>now);
  expect((await source(run,now)).compatibility.ok).toBe(true);
  expect((await source(run,now)).compatibility.ok).toBe(true);
  expect(attempts).toEqual([last.machine]);
  const file = join(run.directory,"checks",String(run.revision),last.machine,`${now-1}.json`);
  expect(JSON.parse(readFileSync(file,"utf8")).stage.expiresAt).toBe(now);
});

test("an unavailable service Node remains a specific refusal before pause",async()=>{
  const f = cohort();
  const p = await collectPreconditions(f.run,now,async machine=>machine === machines[1] ?
    {...f.proofs.get(machine)!,compatible:false,reason:"node-unavailable"} : f.proofs.get(machine));
  expect(p.compatibility).toEqual({ok:false,reason:"node-unavailable"});
  expect(p.sites.size).toBe(0);
});

test("a migration loader capability admits pause, never a stop or a compatible action",async()=>{
  const {run,proofs}=cohort(),base=run.spec;
  const rows=async(machine:string)=>{
    const {inhibited,routerHandoff,reloadDrain,...row}=proofs.get(machine)!;
    return {...row,loaderCapability:hash(inertNotice(id).toString())};
  };
  const collect=()=>collectPreconditions(run,now,rows);
  expect((await collect()).sites.size).toBe(0);
  run.spec={...base,version:3,cutPin:{attempt:id,sha256:digest,bytes:1},generations:Object.fromEntries(machines.map(m=>[m,2])),
    cut:{id:"ledger-v15",mode:"trial",attempt:id,approval:digest,scope:digest,release:digest,old:base.workers,helper:helperPins(machines,digest),
      helperManifestSha256:digest,policy:digest,window:{start:0,end:now+100},environment:"isolated"}};
  expect((await collect()).sites.size).toBe(8);
  const wrong=await collectPreconditions(run,now,async machine=>({...await rows(machine),loaderCapability:hash("another run")}));
  expect(wrong.sites.size).toBe(0);
  const target=run.targets[0],intent={step:"pause" as const,target:target.target,action:digest};
  run.targets=run.targets.map(t=>t!==target?t:{...t,next:"stop",history:[...t.history,{intent,ordinal:2,nonce:id,revision:3,intentAt:now-2,resultAt:now-1,result:{...intent,kind:"success",digest}}]});
  expect((await collect()).sites.has(target.target)).toBe(false);
});
