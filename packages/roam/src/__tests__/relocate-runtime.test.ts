import { afterEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { execFileSync, spawn } from "node:child_process";
import { EventEmitter, once } from "node:events";
import nodeFs, { existsSync, lstatSync, mkdirSync, mkdtempSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { dirname, delimiter } from "node:path";
import * as bytesClient from "../../../herdr/src/client/bytes";
import * as liveness from "../../../herdr/src/client/liveness";
import * as hcApi from "@spider/herdr/client/hc";
import * as launcherApi from "../launcher";
import { selectPlacementLabels } from "@spider/herdr/sessions/launcher";
import * as registry from "@spider/herdr/sessions/registry";
import * as processIdentity from "../../../subagents/src/process-identity";
import { beginPause, endPause } from "../maintenance";
import type { CoreIdentity } from "@spider/herdr/contracts";
import * as handoff from "@spider/herdr/jobs/handoff";
import { claimIdLock, localBootId, type IdLockHandle } from "@spider/herdr/sessions/id-lock";
import { join } from "node:path";
import { migrate, openDb, type Db } from "@spider/db-core";
import * as dbApi from "@spider/db-core";
import { createReplica } from "@spider/db-core/testutil";
import { applyBatch } from "@spider/db-core/roam/apply";
import { validateBatch } from "@spider/db-core/roam/codec";
import { createReplicaEffects } from "@spider/db-core/roam/effects";
import { exportBatch } from "@spider/db-core/roam/export";
import { recordLocation } from "@spider/db-core/roam/catalog";
import * as seedApi from "@spider/db-core/roam/seed";
import { readLocal, writeLocal } from "@spider/db-core/roam/local-state";
import type { InstalledSession, RelocateAdapterOptions, RelocateHome, PlacementV1, RelocatePlan, RunningHome, SessionId, LegacySessionPlacement as SessionPlacement } from "../relocate/types";
import type { Peer, RoamConfig } from "../contracts";
import { DEFAULT_LIMITS, disabledIntercom } from "../contracts";
import { readLocalIdentity } from "../runtime";
import { startV0Hub } from "../relocate/runtime";
import { requestV0Services } from "../relocate/service";
import { revokeMachine } from "../revocation";
import { openJournal } from "../journal";
import { createLocalRuntime, createLocalIO, localLaunchEnvironment, seedLocalPlacement, stopLocalSession, type LocalIO } from "../relocate/local";
import * as localProcesses from "../relocate/local-process";
import { createRelocateAdapters } from "../relocate/adapters";
import { createHomeSupervisor } from "../relocate/supervisor";
import { createHomeStore } from "../relocate/home";
import { json, recordInstalledSession } from "../relocate/journal";
import { beginLocalMove } from "../relocate/transfer";
import { inspectSession } from "../session-file";
import { sessionHome } from "../homes";
import { relocate } from "../relocate/relocate";
import { handleRelocateAgent } from "../relocate/remote";
import { assertSafeHistories, deferred, destination, ports, request, state } from "./relocate-fakes";
const hub = "11111111-1111-4111-8111-111111111111", box = "22222222-2222-4222-8222-222222222222";
const id = "33333333-3333-4333-8333-333333333333" as SessionId;
const movedPlace = {"herdr.space":"spf6222a1106eefe4f6b25302a9d963cfa","herdr.tab":"tbf6222a1106eefe4f6b25302a9d963cfa"};
const movedLabels = [`herdr.space=${movedPlace["herdr.space"]}`,`herdr.tab=${movedPlace["herdr.tab"]}`];
const fixtures: {close():void}[] = [];
afterEach(()=>{ vi.useRealTimers(); vi.restoreAllMocks(); vi.unstubAllEnvs(); for(const f of fixtures.splice(0)) f.close(); });
afterEach(assertSafeHistories);
function runtimeFixture(machine = box) {
 const db = createReplica("global", machine);fixtures.push(db);
 mkdirSync(join(db.root, "roam"), { recursive: true, mode: 0o700 });
 const home: RunningHome = {sessionId:id,machineId:machine,epoch:3,state:"running",destination:null,moveId:"v0-run" as RunningHome["moveId"],updatedAt:1};
 const placement: SessionPlacement = {sessionId:id,machineId:machine,repoKey:"repo",workspaceId:"workspace",repository:"/mapped",cwd:"/mapped/sub",file:"/sessions/exact.jsonl",stores:["global"],historyMachine:machine};
 let current: RelocateHome | null = home;
 let lock: Awaited<ReturnType<LocalIO["inspect"]>> = null;
 let probe: Awaited<ReturnType<LocalIO["probe"]>> = {kind:"absent"};
 let terminals: Awaited<ReturnType<LocalIO["terminals"]>> = [];
 const launches: Parameters<LocalIO["launch"]>[0][] = [];
 const signalled: number[]=[];
 let now = 0;
 const journal = openJournal(join(db.root,"journal.db"));
 const run: RelocateAdapterOptions["git"]["run"] = async()=>{throw new Error("unexpected git");};
 const io: LocalIO = {inspect:async()=>lock,probe:async()=>probe,removeStaleLock:async()=>{},bootId:async()=>"boot",signal:async pid=>{signalled.push(pid);},shutdown:async()=>({ delivered: false }),pause:async()=>{now+=10;},terminals:async()=>terminals,tree:async()=>({descendants:[],groups:[]}),groupBlockers:async()=>[],writerBlockers:async()=>[],launch:async (request,_before,_remaining,admit)=>{const spawn=async()=>{launches.push(request);return {terminal:"core:t"};};return admit ? admit(spawn) : spawn();}};
 const options: RelocateAdapterOptions = {root:db.root,globalDb:db.db,homes:{read:async()=>current,list:async()=>current?[current]:[],initialize:async()=>home,compareAndSwap:async()=>({kind:"conflict",home:current})},journal,config:{enabled:false,role:machine === hub ? "hub" : "box",machineId:machine,hubMachineId:hub,peers:[],discoveryRoots:[],coreUnit:"core",syncMs:10000,limits:{...DEFAULT_LIMITS,readyMs:30},intercom:disabledIntercom()},sync:{start(){},stop(){},sync:async()=>[],barriers:async()=>true},transport:{resolve:async p=>p,bootstrapProbe:async()=>{throw new Error("unused");},exec:async()=>{throw new Error("unexpected remote");},run:async()=>({terminal:"t"}),read:async()=>Buffer.alloc(0),write:async()=>{}},clock:{now:()=>now,later:(_ms,_fn)=>()=>{}},git:{run,journal,limits:DEFAULT_LIMITS,scratch:join(db.root,"git"),worktreeCommand:null},workspaceImport:{run,journal,limits:DEFAULT_LIMITS,scratch:join(db.root,"git"),worktreeCommand:null,resolveCommonRepository:async()=>null,lastExportedSnapshot:async()=>null,verifiedArtifactPath:async()=>null},limits:{...DEFAULT_LIMITS,readyMs:30}};
 return {options,io,home,placement,launches,signalled,setHome:(v:typeof current)=>current=v,setLock:(v:typeof lock)=>lock=v,setProbe:(v:typeof probe)=>probe=v,setTerminals:(v:typeof terminals)=>terminals=v};
}
const readyClock = {now:Date.now,later(ms:number,fn:()=>void){const timer=setTimeout(fn,ms);return ()=>clearTimeout(timer);}};
function placementAnswer() {
 let resolve!: (labels: Readonly<Record<string,string>>) => void;
 const promise = new Promise<Readonly<Record<string,string>>>(done => { resolve=done; });
 return {promise,resolve};
}
function supervisorRace(f: ReturnType<typeof runtimeFixture>, mismatch?: "session" | "checkout" | "epoch") {
 f.options.config.machineId = destination;
 const s = state(), p = ports(s);
 f.io.launch = async launch => { f.launches.push(launch); return {terminal:"core:t"}; };
 f.io.probe = async () => f.launches.length ? {kind:"live",startIdentity:"pi-42",pi:true} : {kind:"absent"};
 vi.spyOn(hcApi,"invokeCli").mockImplementation(async (_binary,argv) => {
  if (argv[0] === "ls") return {terminals:f.launches.length ? [{address:"core:t",state:"live",pid:42}] : []};
  const launch = f.launches.at(-1);
  if (argv[0] !== "get" || !launch) throw new Error("unexpected terminal request");
  return {address:"core:t",state:"live",pid:42,cwd:mismatch === "checkout" ? "/other/sub" : launch.placement.cwd,
   argv:["/usr/bin/env","/bin/pi","--session",launch.placement.file],
   labels:{"spider.kind":"session","spider.session":mismatch === "session" ? "another-session" : launch.home.sessionId,
    "spider.machine":launch.home.machineId,"spider.roam.epoch":String(mismatch === "epoch" ? launch.home.epoch-1 : launch.home.epoch)}};
 });
 f.io.terminals = createLocalIO(f.options).terminals;
 const local = createLocalRuntime(f.options,f.io);
 let hubStart: Awaited<ReturnType<typeof local.start>> | undefined, signal!:()=>void;
 const started = new Promise<void>(resolve => {signal=resolve;});
 p.start = async (home, requested) => {
  const placement = {...requested, historyMachine:home.machineId};
  f.setHome(home);
  const supervisor = createHomeSupervisor({
   machineId:destination, clock:f.options.clock,
   entries:async()=>[{sessionId:home.sessionId,home,placement}],
   owner:local.owner, stop:async()=>{throw new Error("unexpected stop");}, stopStopped:local.enforceStopped,
   activate:async()=>({ok:true,value:undefined}), start:local.start, report() {},
  }, () => {});
  await supervisor.tick();
  hubStart = await local.start(home, placement);
  signal();
  return hubStart;
 };
 p.confirm = local.confirm;
 p.confirmPending = (home,placement)=>local.confirm(home,placement,true);
 return {p,started,hubStart:()=>hubStart};
}
function claimFixtureLock(f: ReturnType<typeof runtimeFixture>) {
 f.setLock({identity:{pid:42,startIdentity:"pi-42"},bootId:"boot",pendingOperationId:null,pendingFile:null,pendingCoreId:null,operationId:null});
 f.setProbe({kind:"live",startIdentity:"pi-42",pi:true});
}
function localCheckout(f: ReturnType<typeof runtimeFixture>) {
 const file = join(f.options.root, "ordinary.jsonl");
 const placement = {...f.placement, file, cwd: f.options.root};
 const moving = {...f.home, state: "moving" as const, destination: hub, moveId: f.home.moveId!};
 f.options.homes.read = async () => moving;
 f.options.git.run = async (_cwd, argv) => {
  if (argv.join(" ") === "git rev-parse --show-toplevel") return Buffer.from(f.options.root);
  throw new Error("unexpected git");
 };
 recordLocation(f.options.globalDb, {sessionId: id, stores: placement.stores, home: moving, file, cwd: placement.cwd});
 writeFileSync(file, JSON.stringify({type: "session", version: 3, id, cwd: placement.cwd, timestamp: "2000-01-01T00:00:00.000Z"}) + "\n");
 vi.spyOn(hcApi, "invokeCli").mockImplementation(async (_binary, argv) => {
  if (argv[0] !== "ls") throw new Error("unexpected hc call");
  return {terminals: []};
 });
 return {file, placement, moving};
}
async function launchGateFixture(mode: "relocated" | "returned" | "reassigned" | "new" | "restart" = "relocated") {
 const machine = mode === "returned" ? hub : box, sourceMachine = mode === "returned" ? box : hub;
 const f = runtimeFixture(machine);
 f.home.moveId = mode === "new" ? null : "v0-44444444-4444-4444-8444-444444444444" as RunningHome["moveId"];
 if (mode === "new") f.home.epoch = 1;
 const historyMachine = mode === "new" || mode === "restart" ? machine : hub;
 const checkout = join(f.options.root, "checkout"), file = join(checkout, "session.jsonl");
 const source = createReplica("worktree", sourceMachine), global = createReplica("global", hub);
 vi.stubEnv("GIT_CEILING_DIRECTORIES", f.options.root);
 fixtures.push(source, global);
 const sourcePlacement = {...f.placement, machineId:sourceMachine, repoKey:"fixture-repo", workspaceId:"fixture-workspace",
  repository:source.root, cwd:source.root, file:join(source.root,"session.jsonl"), stores:[source.storeKey], historyMachine};
 const placement = {...sourcePlacement, machineId:machine, repository:checkout, cwd:checkout, file};
 mkdirSync(join(checkout, ".spider"), {recursive:true});
 const project = openDb(join(checkout, ".spider", "project.db"));
 fixtures.unshift(project);
 migrate(project, "worktree", {machineId:machine, globalRoot:f.options.root});
 project.prepare("UPDATE roam_meta SET store_key=?").run(source.storeKey);
 f.options.globalDb.prepare("INSERT INTO roam_workspace_maps(repo_key,workspace_id,path) VALUES (?, ?, ?)")
  .run(placement.repoKey, placement.workspaceId, checkout);
 f.options.homes = createHomeStore({db:f.options.globalDb, hubMachineId:hub, localMachineId:machine});
 const start = f.io.launch;
 f.io.launch = async request => {
  // Model the startup upsert. If the row is absent, the real DB assigns the local origin.
  project.prepare("INSERT INTO sessions(id,started_at) VALUES (?,2) ON CONFLICT(id) DO UPDATE SET ended_at=NULL").run(id);
  return start(request);
 };
 const timestamp = "2000-01-01T00:00:00Z";
 writeFileSync(file, [
  {type:"session", version:3, id, cwd:checkout, timestamp},
  {type:"message", id:"entry", parentId:null, timestamp, message:{role:"user", content:[{type:"text",text:"fixture"}]}},
 ].map(line=>JSON.stringify(line)).join("\n")+"\n");
 let installation: {plan: RelocatePlan; installed: InstalledSession} | undefined;
 if (mode === "relocated" || mode === "returned") {
  const plan: RelocatePlan = {moveId:f.home.moveId!, source:{...f.home, machineId:sourceMachine, epoch:1, moveId:null}, sourcePlacement,
   destinationPlacement:placement, destinationPrerequisites:[], startedAt:f.home.updatedAt};
  beginLocalMove(plan,f.options);
  const session = await inspectSession(file,id,undefined,f.options.limits);
  const installed = {placement,session};
  recordInstalledSession(f.options.journal,plan.moveId,installed);
  installation = {plan,installed};
 }
 writeLocal(f.options.globalDb,"relocate-managed",id,placement);
 global.db.exec("UPDATE roam_meta SET capture_enabled=1");
 const homeDb = mode === "returned" ? f.options.globalDb : global.db;
 homeDb.prepare("INSERT INTO session_homes VALUES (?, ?, ?, ?, ?, 'running', NULL)")
  .run(id,machine,f.home.epoch,f.home.moveId,f.home.updatedAt);
 const importBatch = async (from: typeof source, to: Db) => {
  const batch = await exportBatch(from.db,{after:0,targetBytes:16_384,batchId:`fixture-${from.storeKey}`},{encode:(_entity,body)=>body});
  expect(batch.header.count).toBe(1);
  const now = Date.now();
  const valid = await validateBatch(batch,{storeKey:from.storeKey,senderMachine:from.machineId,senderStream:batch.header.senderStream,now});
  applyBatch(to,valid,{hubMachine:hub,effects:createReplicaEffects(()=>{}),now,sessionHome:key=>sessionHome(f.options.globalDb,key)});
 };
 if (mode !== "returned") await importBatch(global,f.options.globalDb);
 const local = createLocalRuntime(f.options,f.io), supervisor = createRelocateAdapters(f.options).supervisor;
 const report = vi.fn(supervisor.report);
 const loop = createHomeSupervisor({...supervisor,...local,report},()=>{});
 return {f,local,placement,project,loop,report,installation,async importSession() {
  source.db.exec("UPDATE roam_meta SET capture_enabled=1");
  source.db.prepare("INSERT INTO roam_sessions(session_id,epoch,state) VALUES (?,1,'active')").run(id);
  source.db.prepare("INSERT INTO sessions(id,started_at,origin_machine) VALUES (?,1,?)").run(id,historyMachine);
  await importBatch(source,project);
 }, sessionRow:()=>project.prepare("SELECT origin_machine,started_at FROM sessions WHERE id=?").get(id)};
}

describe("v0 local runtime",()=>{
 it.each([["session", "/bin/bash"], ["session", "/bin/sh"], ["session", "/usr/bin/bash"], ["session", "-bash"], ["job", "/bin/bash"], ["subagent-viewer", "/bin/bash"]])("starts past a non-Pi %s terminal with %s", async (kind, shell) => {
  const {f,local,placement} = await launchGateFixture("new");
  const pi = join(f.options.root,"pi"); writeFileSync(pi,"#!/bin/sh\n",{mode:0o700});
  vi.stubEnv("SPIDER_ROAM_PI",pi);
  vi.spyOn(hcApi,"observeCoreIdentity").mockResolvedValue({coreId:"selected",sessionNamespace:"selected",socket:"/selected.sock"} as CoreIdentity);
  const labels = {"spider.kind":kind,"spider.session":id,"spider.machine":box,"spider.roam.epoch":"3","herdr.space":"sp-1","herdr.tab":"tb-1","herdr.close":"park"};
  const calls: string[][] = []; let finished=false, launched=false;
  vi.spyOn(hcApi,"invokeCli").mockImplementation(async(_binary,argv)=>{
   calls.push([...argv]);
   if (argv[0] === "ls") return {terminals:[{address:"t7",state:finished?"finished":"live",pid:42}, ...(launched ? [{address:"selected:t",state:"live",pid:43}] : [])]};
   if (argv[0] === "get" && argv[1] === "selected:t") return {address:"selected:t",state:"live",pid:43,argv:["pi","--session",placement.file],cwd:placement.cwd,labels:{...labels,"spider.kind":"session"}};
   if (argv[0] === "get") return {address:"t7",identity:"terminal-identity",state:finished?"finished":"live",pid:42,argv:[shell],foreground:{name:"bash"},keep:true,created_ms:5,labels};
   if (argv[0] === "run") {launched=true; return {address:"selected:t"};}
   if (argv[0] === "keep" || argv[0] === "rm") return {};
   if (argv[0] === "kill") {finished=true;return {};}
   throw new Error("unexpected hc call");
  });
  const native = createLocalIO(f.options,{shell:async()=>"shell-42",tree:async()=>({descendants:[],groups:[]})}); f.io.terminals = native.terminals; f.io.launch = native.launch; f.io.cleanup = native.cleanup;
  f.io.fileLease = async()=>null;
  f.io.probe = async pid=>pid === 43 ? {kind:"live",startIdentity:"pi-43",pi:true} : {kind:"live",startIdentity:"shell-42",pi:false};
  f.io.tree = async()=>({descendants:[],groups:[]});
  expect(await local.start(f.home,placement)).toEqual({ok:true,value:{terminal:"selected:t"}});
  const run = calls.find(args=>args[0] === "run")!;
  if (kind === "session") expect(run).toEqual(expect.arrayContaining(["herdr.space=sp-1","herdr.tab=tb-1","herdr.close=park"]));
  expect(calls.some(args=>args[0] === "kill" || args[0] === "keep")).toBe(false);
  f.setLock({identity:{pid:43,startIdentity:"pi-43"},bootId:"boot",pendingOperationId:null,pendingFile:null,pendingCoreId:null,operationId:null});
  expect(await local.owner(id)).toMatchObject({kind:"live",terminal:"selected:t"});
  const operations=calls.map(args=>args[0]);
  if (kind === "session") {
   expect(operations.indexOf("run")).toBeLessThan(operations.indexOf("keep"));
   expect(calls.find(args=>args[0]==="keep")).toEqual(["keep","t7","--off","--json"]);
   expect(operations.indexOf("keep")).toBeLessThan(operations.indexOf("kill"));
   expect(operations.indexOf("kill")).toBeLessThan(operations.indexOf("rm"));
  } else expect(operations).not.toContain("kill");
 });
 it("leaves the shell if the replacement terminal exits before cleanup",async()=>{
  const f=runtimeFixture(), local=createLocalRuntime(f.options,f.io);
  f.setLock({identity:{pid:43,startIdentity:"pi-43"},bootId:"boot",pendingOperationId:null,pendingFile:null,pendingCoreId:null,operationId:null});
  f.setProbe({kind:"live",startIdentity:"pi-43",pi:true});
  f.setTerminals([{terminal:"selected:t",state:"live",pid:43,kind:"session"}]);
  vi.spyOn(hcApi,"observeCoreIdentity").mockResolvedValue({coreId:"selected",sessionNamespace:"selected",socket:"/selected.sock"} as CoreIdentity);
  const calls:string[][]=[];
  vi.spyOn(hcApi,"invokeCli").mockImplementation(async(_binary,argv)=>{
   calls.push([...argv]);
   if(argv[0]==="ls")return {terminals:[{address:"t7",state:"live",pid:42}]};
   if(argv[0]==="get" && argv[1]==="selected:t")return {address:"selected:t",state:"finished",pid:43};
   if(argv[0]==="get")return {address:"t7",identity:"terminal-identity",state:"live",pid:42,keep:true,argv:["/bin/bash"],labels:{"spider.kind":"session","spider.session":id}};
   if(argv[0]==="keep" || argv[0]==="kill")return {};
   throw new Error("unexpected hc call");
  });
  f.io.cleanup=createLocalIO(f.options,{shell:async()=>"shell",tree:async()=>({descendants:[],groups:[]})}).cleanup;
  expect(await local.owner(id)).toMatchObject({kind:"live",terminal:"selected:t"});
  expect(calls.some(args=>args[0]==="keep" || args[0]==="kill")).toBe(false);
 });
 it.each(["non-shell", "child", "changed"] as const)("leaves a restored terminal with a %s alone",async mode=>{
  const {f,local,placement}=await launchGateFixture("new");
  const pi=join(f.options.root,"pi"); writeFileSync(pi,"#!/bin/sh\n",{mode:0o700});
  vi.stubEnv("SPIDER_ROAM_PI",pi);
  vi.spyOn(hcApi,"observeCoreIdentity").mockResolvedValue({coreId:"selected",sessionNamespace:"selected",socket:"/selected.sock"} as CoreIdentity);
  const calls:string[][]=[];
  const labels={"spider.kind":"session","spider.session":id,"herdr.space":"sp-1","herdr.tab":"tb-1"};
  vi.spyOn(hcApi,"invokeCli").mockImplementation(async(_binary,argv)=>{
   calls.push([...argv]);
   if(argv[0]==="ls")return {terminals:[{address:"t7",state:"live",pid:42}]};
   if(argv[0]==="get" && argv[1]==="selected:t")return {address:"selected:t",state:"live",pid:43,labels};
   if(argv[0]==="get")return {address:"t7",identity:mode === "changed" && calls.some(args=>args[0]==="keep") ? "replacement" : "terminal-identity",state:"live",pid:42,keep:true,argv:[mode === "non-shell" ? "/usr/bin/node" : "/bin/bash"],labels};
   if(argv[0]==="run")return {address:"selected:t"};
   if(argv[0]==="keep")return {};
   throw new Error("unexpected hc call");
  });
  const native=createLocalIO(f.options,{shell:async()=>"shell",tree:async()=>({descendants:mode === "child" ? [{pid:43,startIdentity:"child",command:"node"}] : [],groups:[]})});
  f.io.terminals=native.terminals; f.io.launch=native.launch; f.io.cleanup=native.cleanup; f.io.fileLease=async()=>null;
  f.io.probe=async()=>({kind:"live",startIdentity:"shell",pi:false});
  f.io.tree=async()=>({descendants:[{pid:43,startIdentity:"child",command:"node"}],groups:[]});
  expect(await local.start(f.home,placement)).toEqual({ok:true,value:{terminal:"selected:t"}});
  await f.io.cleanup!(id,"selected:t",43);
  expect(calls.some(args=>args[0]==="kill" || args[0]==="rm")).toBe(false);
  if (mode === "child") expect(calls.filter(args=>args[0]==="keep")).toEqual([["keep","t7","--off","--json"],["keep","t7","--json"]]);
  else if (mode === "changed") expect(calls.filter(args=>args[0]==="keep")).toEqual([["keep","t7","--off","--json"]]);
  else expect(calls.some(args=>args[0]==="keep")).toBe(false);
 });
 it("starts past a session shell with non-Pi children without killing it", async()=>{
  const f=runtimeFixture(), local=createLocalRuntime(f.options,f.io);
  f.setTerminals([{terminal:"t7",state:"live",pid:42,kind:"session"}]);
  f.io.probe=async()=>({kind:"live",startIdentity:"shell",pi:false});
  f.io.tree=async()=>({descendants:[{pid:43,startIdentity:"child",command:"node"}],groups:[]});
  expect(await local.start(f.home,f.placement)).toEqual({ok:true,value:{terminal:"core:t"}});
  expect(f.signalled).toEqual([]);
 });
 it("reclaims an ID lock when its PID was reused", async()=>{
  const f=runtimeFixture(), local=createLocalRuntime(f.options,f.io);
  claimFixtureLock(f);
  f.setProbe({kind:"live",startIdentity:"reused",pi:false});
  f.io.removeStaleLock=async()=>{f.setLock(null);};
  expect(await local.owner(id)).toEqual({kind:"free"});
 });
 it("clears a stale lock after PID reuse without claiming ownership", async()=>{
  const f=runtimeFixture(), native=createLocalIO(f.options);
  const boot=await localBootId(); expect(boot).not.toBe("");
  await claimIdLock(join(f.options.root,"herdr"),id,{pid:process.pid,startIdentity:"previous-process"},async()=>({kind:"absent"}),{bootId:async()=>boot});
  f.io.inspect=native.inspect; f.io.probe=native.probe; f.io.removeStaleLock=native.removeStaleLock; f.io.bootId=async()=>boot;
  expect(await createLocalRuntime(f.options,f.io).owner(id)).toEqual({kind:"free"});
  expect(await native.inspect(id)).toBeNull();
 });
 it("does not reclaim a reused PID while its handoff is pending", async()=>{
  const f=runtimeFixture(), native=createLocalIO(f.options);
  const boot=await localBootId(); expect(boot).not.toBe("");
  const old=await claimIdLock(join(f.options.root,"herdr"),id,{pid:process.pid,startIdentity:"previous-process"},async()=>({kind:"absent"}),{bootId:async()=>boot});
  await old.prepareHandoff("pending-operation");
  f.io.inspect=native.inspect; f.io.probe=native.probe; f.io.removeStaleLock=native.removeStaleLock; f.io.bootId=async()=>boot;
  expect(await createLocalRuntime(f.options,f.io).owner(id)).toEqual({kind:"unknown"});
  expect((await native.inspect(id))?.pendingOperationId).toBe("pending-operation");
 });
 it.each([
  ["plain shell", 42, ["/bin/bash"], {pid:42,name:"bash"}, "free"],
  ["non-shell command", 42, ["/usr/bin/node"], {pid:42,name:"node"}, "unknown"],
  ["shell with a Pi foreground", 42, ["/bin/bash"], {pid:43,name:"pi"}, "unknown"],
  ["missing foreground", 42, ["/bin/bash"], null, "unknown"],
  ["missing PID", null, ["/bin/bash"], null, "unknown"],
 ] as const)("handles an unknown process probe with %s", async (_name, pid, command, foreground, expected) => {
  const f=runtimeFixture(), local=createLocalRuntime(f.options,f.io);
  vi.spyOn(hcApi,"invokeCli").mockImplementation(async (_binary, argv) => argv[0] === "ls"
   ? {terminals:[{address:"t7",state:"live",pid}]}
   : {address:"t7",state:"live",pid,argv:command,foreground,labels:{"spider.kind":"session","spider.session":id}});
  f.io.terminals=createLocalIO(f.options).terminals;
  f.io.probe=async()=>({kind:"unknown"});
  expect(await local.owner(id)).toEqual({kind:expected});
  if (expected === "unknown") {
   expect((await local.start(f.home,f.placement)).ok).toBe(false);
   expect(f.launches).toHaveLength(0);
  }
 });
 it.each([true, false])("retries a changed child ancestry before stopping (settles=%s)", async settles => {
  const f=runtimeFixture();
  const moving={...f.home,state:"moving" as const,destination:hub,moveId:f.home.moveId!};
  claimFixtureLock(f);
  let owner=true, child=true, reads=0;
  f.io.probe=async pid => pid === 42 && owner ? {kind:"live",startIdentity:"pi-42",pi:true}
   : pid === 43 && child ? {kind:"live",startIdentity:"tool",pi:false} : {kind:"absent"};
  f.io.tree=async () => ({descendants:[{pid:43,startIdentity:"tool",command:"tool",...(++reads === 1 || !settles ? {ancestryVerified:false as const} : {})}],groups:[]});
  f.io.signal=async pid => { f.signalled.push(pid); if(pid === 42) {owner=false;f.setLock(null);} if(pid === 43) child=false; };
  const result=await stopLocalSession(id,moving,f.io,f.options.clock,30);
  if(settles) { expect(result).toEqual({ok:true,value:undefined}); expect(f.signalled).toEqual([43,42]); }
  else { expect(result).toMatchObject({ok:false,refusal:{code:"session-busy"}}); expect(f.signalled).toEqual([]); }
 });
 it.each([null, 42])("blocks a starting Pi whose PID %s is unverified", async pid=>{
  const f=runtimeFixture(), local=createLocalRuntime(f.options,f.io);
  f.setTerminals([{terminal:"t7",state:"live",pid,kind:"session",launch:{sessionId:id,machineId:box,epoch:3,cwd:f.placement.cwd,file:f.placement.file}}]);
  f.io.probe=async()=>({kind:"unknown"});
  expect(await local.owner(id)).toEqual({kind:"unknown"});
  expect((await local.start(f.home,f.placement)).ok).toBe(false);
  expect(f.launches).toHaveLength(0);
 });
 it("recognizes an unprobed Pi launch from Herdr argv", async()=>{
  const f=runtimeFixture(), local=createLocalRuntime(f.options,f.io);
  vi.spyOn(hcApi,"invokeCli").mockImplementation(async(_binary,argv)=>{
   if (argv[0] === "ls") return {terminals:[{address:"t7",state:"live",pid:null}]};
   if (argv[0] === "get") return {address:"t7",state:"live",pid:null,cwd:f.placement.cwd,
    argv:["/usr/bin/env","SPIDER_ROAM=1","/usr/bin/pi","--session",f.placement.file],
    labels:{"spider.kind":"session","spider.session":id,"spider.machine":box,"spider.roam.epoch":"3"}};
   throw new Error("unexpected hc call");
  });
  f.io.terminals=createLocalIO(f.options).terminals;
  expect(await local.owner(id)).toEqual({kind:"unknown"});
  expect((await local.start(f.home,f.placement)).ok).toBe(false);
  expect(f.launches).toHaveLength(0);
 });
 it("starts past a labelled terminal with a confirmed dead PID",async()=>{
  const f=runtimeFixture(),local=createLocalRuntime(f.options,f.io);
  f.setTerminals([{terminal:"t7",state:"live",pid:42,kind:"session",launch:{sessionId:id,machineId:box,epoch:3,cwd:f.placement.cwd,file:f.placement.file}}]);
  expect(await local.start(f.home,f.placement)).toEqual({ok:true,value:{terminal:"core:t"}});
 });
 it("does not start while a labelled session terminal has a Pi descendant", async()=>{
  const f=runtimeFixture(), local=createLocalRuntime(f.options,f.io);
  f.setTerminals([{terminal:"t7",state:"live",pid:42,kind:"session"}]);
  f.io.probe=async pid=>pid === 43 ? {kind:"live",startIdentity:"pi",pi:true} : {kind:"live",startIdentity:"shell",pi:false};
  f.io.tree=async()=>({descendants:[{pid:43,startIdentity:"pi",command:"pi"}],groups:[]});
  expect(await local.owner(id)).toEqual({kind:"unknown"});
  expect((await local.start(f.home,f.placement)).ok).toBe(false);
  expect(f.launches).toHaveLength(0);
 });
 it("finds the ID-locked Pi inside its labelled terminal",async()=>{
  const f=runtimeFixture(), local=createLocalRuntime(f.options,f.io);
  f.setLock({identity:{pid:43,startIdentity:"pi"},bootId:"boot",pendingOperationId:null,pendingFile:null,pendingCoreId:null,operationId:null});
  f.setTerminals([{terminal:"t7",state:"live",pid:42,kind:"session"}]);
  f.io.probe=async pid=>pid === 43 ? {kind:"live",startIdentity:"pi",pi:true} : {kind:"live",startIdentity:"shell",pi:false};
  f.io.tree=async()=>({descendants:[{pid:43,startIdentity:"pi",command:"pi"}],groups:[]});
  expect(await local.owner(id)).toEqual({kind:"live",pid:43,terminal:"t7"});
 });
 it("ignores a Pi descendant whose PID has been reused",async()=>{
  const f=runtimeFixture(), local=createLocalRuntime(f.options,f.io);
  f.setTerminals([{terminal:"t7",state:"live",pid:42,kind:"session"}]);
  f.io.probe=async pid=>({kind:"live",startIdentity:pid === 43 ? "new" : "shell",pi:false});
  f.io.tree=async()=>({descendants:[{pid:43,startIdentity:"old",command:"pi"}],groups:[]});
  expect(await local.owner(id)).toEqual({kind:"free"});
 });
 it("rechecks for a Pi in the labelled terminal after placement lookup",async()=>{
  const {f,local,placement}=await launchGateFixture("new");
  const pi=join(f.options.root,"pi"); writeFileSync(pi,"#!/bin/sh\n",{mode:0o700});
  vi.stubEnv("SPIDER_ROAM_PI",pi);
  vi.spyOn(hcApi,"observeCoreIdentity").mockResolvedValue({coreId:"selected",sessionNamespace:"selected",socket:"/selected.sock"} as CoreIdentity);
  const entered=deferred(), answer=placementAnswer();
  const original=launcherApi.createLocalExactHc;
  vi.spyOn(launcherApi,"createLocalExactHc").mockImplementation(input=>({...original(input),placementLabels:async()=>{entered.resolve();return answer.promise;}}));
  const runs:string[][]=[];
  vi.spyOn(hcApi,"invokeCli").mockImplementation(async(_binary,argv)=>{if(argv[0]==="ls")return {terminals:[]}; runs.push([...argv]);return {address:"selected:t"};});
  let isPi=false;
  f.setTerminals([{terminal:"t7",state:"live",pid:42,kind:"session"}]);
  f.io.probe=async()=>({kind:"live",startIdentity:"process",pi:isPi});
  f.io.fileLease=async()=>null; f.io.launch=createLocalIO(f.options).launch;
  const pending=local.start(f.home,placement);
  onTestFinished(()=>{answer.resolve({});});
  await entered.promise; isPi=true; answer.resolve({});
  expect(await pending).toMatchObject({ok:false,refusal:{code:"start-pending"}});
  expect(runs.filter(args=>args[0]==="run")).toHaveLength(0);
 });
 it.each([false,true])("does not run a v0 native launch after pause during placement lookup (resume=%s)",async resume=>{
  const {f,local,placement}=await launchGateFixture("new");
  writeFileSync(join(f.options.root, "roam", "config.json"), "{}", { mode: 0o600 });
  const pi=join(f.options.root,"pi"); writeFileSync(pi,"#!/bin/sh\n",{mode:0o700});
  vi.stubEnv("SPIDER_ROAM_PI",pi);
  vi.spyOn(hcApi,"observeCoreIdentity").mockResolvedValue({coreId:"selected",sessionNamespace:"selected",socket:"/selected.sock"} as CoreIdentity);
  const entered=deferred(), answer=placementAnswer();
  const original=launcherApi.createLocalExactHc;
  vi.spyOn(launcherApi,"createLocalExactHc").mockImplementation(input=>({...original(input),placementLabels:async()=>{entered.resolve();return answer.promise;}}));
  const runs:string[][]=[];
  vi.spyOn(hcApi,"invokeCli").mockImplementation(async(_binary,argv)=>{if(argv[0]==="ls")return {terminals:[]}; runs.push([...argv]);return {address:"selected:t"};});
  f.io.fileLease=async()=>null; f.io.launch=createLocalIO(f.options).launch;
  const pending=local.start(f.home,placement);
  onTestFinished(()=>answer.resolve({}));
  await entered.promise;
  const run="aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
  await beginPause(f.options.root,run); if(resume) await endPause(f.options.root,run);
  answer.resolve({});
  expect(await pending).toMatchObject({ok:false});
  expect(runs.filter(args=>args[0]==="run")).toHaveLength(0);
 });
 it("remembers a live session's changed placement after its terminal disappears",async()=>{
  const f=runtimeFixture(), local=createLocalRuntime(f.options,f.io), pi=join(f.options.root,"pi");
  writeFileSync(pi,"#!/bin/sh\n",{mode:0o700}); vi.stubEnv("SPIDER_ROAM_PI",pi);
  vi.spyOn(hcApi,"observeCoreIdentity").mockResolvedValue({coreId:"selected",sessionNamespace:"selected",socket:"/selected.sock"} as CoreIdentity);
  let present=true; const runs:string[][]=[];
  vi.spyOn(hcApi,"invokeCli").mockImplementation(async(_binary,argv)=>{
   if(argv[0]==="ls")return {terminals:present?[{address:"t7",state:"live",pid:42}]:[]};
   if(argv[0]==="get")return {address:"t7",state:"live",pid:42,created_ms:5,labels:{"spider.kind":"session","spider.session":id,"herdr.space":"sp-moved","herdr.tab":"tb-moved","herdr.close":"kill"}};
   if(argv[0]==="run"){runs.push([...argv]);return {address:"selected:t"};}
   throw new Error("unexpected hc call");
  });
  const native=createLocalIO(f.options); f.io.terminals=native.terminals;
  claimFixtureLock(f);
  expect(await local.owner(id)).toEqual({kind:"live",pid:42,terminal:"t7"});
  present=false; f.setLock(null);
  await native.launch({home:f.home,placement:f.placement});
  expect(runs[0]).toEqual(expect.arrayContaining(["herdr.space=sp-moved","herdr.tab=tb-moved","herdr.close=kill"]));
 });
 it("restarts in the last live placement after terminal removal despite older history",async()=>{
  const f=runtimeFixture(), local=createLocalRuntime(f.options,f.io), pi=join(f.options.root,"pi");
  writeFileSync(pi,"#!/bin/sh\n",{mode:0o700}); vi.stubEnv("SPIDER_ROAM_PI",pi);
  vi.spyOn(hcApi,"observeCoreIdentity").mockResolvedValue({coreId:"selected",sessionNamespace:"selected",socket:"/selected.sock"} as CoreIdentity);
  writeLocal(f.options.globalDb,"herdr-placement",id,{"herdr.space":"space-a","herdr.tab":"tab-a"});
  let present=true; const runs:string[][]=[];
  vi.spyOn(hcApi,"invokeCli").mockImplementation(async(_binary,argv)=>{
   if(argv[0]==="ls")return {terminals:[{address:"old",state:"finished"},...(present?[{address:"moved",state:"live",pid:42}]:[])]};
   if(argv[0]==="get" && argv[1]==="old")return {address:"old",state:"finished",created_ms:1,labels:{"spider.kind":"session","spider.session":id,"herdr.space":"space-a","herdr.tab":"tab-a"}};
   if(argv[0]==="get" && argv[1]==="moved")return {address:"moved",state:"live",pid:42,created_ms:2,labels:{"spider.kind":"session","spider.session":id,"herdr.space":"space-b","herdr.tab":"tab-b","herdr.close":"park"}};
   if(argv[0]==="run"){runs.push([...argv]);return {address:"selected:t"};}
   throw new Error("unexpected hc call");
  });
  const native=createLocalIO(f.options); f.io.terminals=native.terminals;
  claimFixtureLock(f);
  expect(await local.owner(id)).toEqual({kind:"live",pid:42,terminal:"moved"});
  present=false; f.setLock(null);
  await native.launch({home:f.home,placement:f.placement});
  await native.launch({home:f.home,placement:f.placement});
  expect(runs).toHaveLength(2);
  for(const run of runs) expect(run).toEqual(expect.arrayContaining(["herdr.space=space-b","herdr.tab=tab-b","herdr.close=park"]));
 });
 it("uses saved placement when the terminal lookup times out",async()=>{
  const f=runtimeFixture(),pi=join(f.options.root,"pi"); writeFileSync(pi,"#!/bin/sh\n",{mode:0o700});
  vi.stubEnv("SPIDER_ROAM_PI",pi); f.options.limits={...f.options.limits,controlMs:4_000};
  vi.spyOn(hcApi,"observeCoreIdentity").mockResolvedValue({coreId:"selected",sessionNamespace:"selected",socket:"/selected.sock"} as CoreIdentity);
  let hang=false; const entered=deferred(), answer=placementAnswer();
  const original=launcherApi.createLocalExactHc;
  vi.spyOn(launcherApi,"createLocalExactHc").mockImplementation(input=>({...original(input),placementLabels:async()=>{
   if (hang) { entered.resolve(); return answer.promise; }
   return {"herdr.space":"sp-1","herdr.tab":"tb-1","herdr.close":"park"};
  }}));
  const runs:string[][]=[];
  vi.spyOn(hcApi,"invokeCli").mockImplementation(async(_binary,argv)=>{if(argv[0]==="ls")return {terminals:[]}; runs.push([...argv]);return {address:"selected:t"};});
  await createLocalIO(f.options).launch({home:f.home,placement:f.placement});
  hang=true; vi.useFakeTimers({toFake:["Date","performance","setTimeout","clearTimeout"]});
  onTestFinished(()=>{answer.resolve({});vi.useRealTimers();});
  const pending=createLocalIO(f.options).launch({home:f.home,placement:f.placement});
  await entered.promise; await vi.advanceTimersByTimeAsync(4_000);
  await pending;
  expect(runs[1]).toEqual(expect.arrayContaining(["herdr.space=sp-1","herdr.tab=tb-1","herdr.close=park"]));
 });
 it("reapplies placement from a successful launch after the old terminal is removed",async()=>{
  const f=runtimeFixture(),pi=join(f.options.root,"pi"); writeFileSync(pi,"#!/bin/sh\n",{mode:0o700});
  vi.stubEnv("SPIDER_ROAM_PI",pi);
  vi.spyOn(hcApi,"observeCoreIdentity").mockResolvedValue({coreId:"selected",sessionNamespace:"selected",socket:"/selected.sock"} as CoreIdentity);
  let previous=true; const runs:string[][]=[];
  vi.spyOn(hcApi,"invokeCli").mockImplementation(async(_binary,argv)=>{
   if(argv[0]==="ls")return {terminals:previous?[{address:"t7",state:"finished"}]:[]};
   if(argv[0]==="get")return {address:"t7",state:"finished",created_ms:5,labels:{"spider.kind":"session","spider.session":id,"herdr.space":"sp-1","herdr.tab":"tb-1","herdr.close":"park"}};
   if(argv[0]==="run"){runs.push([...argv]);return {address:"selected:t"};}
   throw new Error("unexpected hc call");
  });
  await createLocalIO(f.options).launch({home:f.home,placement:f.placement});
  previous=false;
  await createLocalIO(f.options).launch({home:f.home,placement:f.placement});
  expect(runs).toHaveLength(2);
  expect(runs[1]).toEqual(expect.arrayContaining(["herdr.space=sp-1","herdr.tab=tb-1","herdr.close=park"]));
 });
 it("waits for the committed worktree row for a relocated session",async()=>{
  const {f,loop,report,sessionRow,importSession} = await launchGateFixture();
  expect(await f.options.homes.read(id)).toEqual(f.home);
  // Repeated pending passes must not exhaust retries or require advancing the clock.
  for (let pass=0; pass<6; pass++) {
   await loop.tick();
   expect(f.launches).toHaveLength(0);
   expect(sessionRow()).toBeUndefined();
   expect(await f.options.homes.read(id)).toEqual(f.home);
  }
  expect(report).toHaveBeenCalledExactlyOnceWith(id,expect.objectContaining({code:"start-pending",message:expect.stringMatching(/session data has not arrived/i)}));

  await importSession();
  await loop.tick();
  expect(f.launches).toHaveLength(1);
  expect(sessionRow()).toEqual({origin_machine:hub,started_at:1});
 });
 it.each(["import", "deadline"] as const)("keeps the same start request pending until the checkout %s", async event => {
  const {f,local,placement,sessionRow,importSession} = await launchGateFixture();
  expect(await local.activate(f.home,placement)).toEqual({ok:true,value:undefined});
  const waiting = deferred();
  let expire: (() => void) | undefined;
  f.options.limits = {...f.options.limits, readyMs:5_000};
  f.options.clock = { ...readyClock, later(ms, fn) { expire = fn; waiting.resolve(); return readyClock.later(ms, fn); } };
  const started = local.start(f.home,placement,{ waitForSessionRow:true });
  try {
   const first = await Promise.race([started, waiting.promise]);
   expect(first).toBeUndefined();
   expect(f.launches).toHaveLength(0);
   expect(sessionRow()).toBeUndefined();
   if (event === "deadline") {
    expire!();
    expect(await started).toMatchObject({ok:false,refusal:{code:"start-pending"}});
    expect(f.launches).toHaveLength(0);
    expect(sessionRow()).toBeUndefined();
    return;
   }
   await importSession();
   expect(await started).toEqual({ok:true,value:{terminal:"core:t"}});
   expect(f.launches).toHaveLength(1);
   expect(sessionRow()).toEqual({origin_machine:hub,started_at:1});
  } finally { expire?.(); await started; }
 });
 it("starts after the checkout import even when no file notice arrives", async () => {
  const {f,local,placement,project,sessionRow,importSession} = await launchGateFixture();
  expect(await local.activate(f.home,placement)).toEqual({ok:true,value:undefined});
  const waiting = deferred();
  let expire: (() => void) | undefined;
  f.options.limits = {...f.options.limits, readyMs:5_000};
  f.options.clock = { ...readyClock, later(ms, fn) { expire = fn; waiting.resolve(); return readyClock.later(ms, fn); } };
  // File notices are best effort. On macOS a watch starts only when the event loop next polls.
  const close = vi.fn();
  const silent = vi.spyOn(nodeFs, "watch").mockImplementation((() => Object.assign(new EventEmitter(), { close })) as unknown as typeof nodeFs.watch);
  syncBuiltinESMExports();
  onTestFinished(() => { silent.mockRestore(); syncBuiltinESMExports(); });
  const started = local.start(f.home,placement,{ waitForSessionRow:true });
  try {
   expect(await Promise.race([started, waiting.promise])).toBeUndefined();
   expect(f.launches).toHaveLength(0);
   await importSession();
   expect(await started).toEqual({ok:true,value:{terminal:"core:t"}});
   expect(f.launches).toHaveLength(1);
   expect(sessionRow()).toEqual({origin_machine:hub,started_at:1});
   expect(silent.mock.calls.map(([path]) => path)).toEqual([dirname(project.raw.name)]);
   expect(close).toHaveBeenCalledOnce();
  } finally { expire?.(); await started; }
 });
 it("starts a session returned to the origin on the first attempt when its row is already there", async () => {
  const {f,local,placement,project,sessionRow} = await launchGateFixture("returned");
  project.prepare("INSERT INTO sessions(id,started_at) VALUES (?,1)").run(id);
  expect(await local.activate(f.home,placement)).toMatchObject({ok:true});
  expect(await local.start(f.home,placement)).toMatchObject({ok:true});
  expect(f.launches).toHaveLength(1);
  expect(sessionRow()).toEqual({origin_machine:hub,started_at:1});
 });
 it("refuses a child session imported after activation at launch and on reactivation", async () => {
  const {f,local,placement,project,importSession} = await launchGateFixture();
  expect(await local.activate(f.home,placement)).toMatchObject({ok:true});
  await importSession();
  project.prepare("UPDATE sessions SET parent_session_id='another-session' WHERE id=?").run(id);
  expect(await local.start(f.home,placement)).toMatchObject({ok:false,refusal:{code:"home-conflict"}});
  expect(await local.activate(f.home,placement)).toMatchObject({ok:false,refusal:{code:"home-unavailable"}});
  expect(f.launches).toHaveLength(0);
 });
 it("never starts a relocated session with a conflicting origin",async()=>{
  const {f,project,loop,report,sessionRow} = await launchGateFixture();
  project.prepare("INSERT INTO sessions(id,started_at) VALUES (?,2)").run(id);
  for (let pass=0; pass<2; pass++) {
   await loop.tick();
   expect(f.launches).toHaveLength(0);
   expect(sessionRow()).toEqual({origin_machine:box,started_at:2});
  }
  expect(report).toHaveBeenCalledExactlyOnceWith(id,expect.objectContaining({code:"home-conflict",message:expect.stringMatching(/different origin/i)}));
 });
 it.each(["checkout", "mapping"] as const)("refuses a mismatch in the installed %s", async mismatch => {
  const {f, local, placement, importSession} = await launchGateFixture();
  await importSession();
  let requested = placement;
  if (mismatch === "checkout") requested = {...placement,workspaceId:"wrong-workspace"};
  else f.options.globalDb.prepare("UPDATE roam_workspace_maps SET path=?").run(join(f.options.root,"other"));
  const result = await local.start(f.home, requested);
  expect(result).toMatchObject({ok:false,refusal:{code:"home-conflict",message:expect.stringMatching(
   mismatch === "checkout" ? /installed session checkout/ : /checkout mapping has changed/),
   nextStep:expect.stringMatching(/restore the installed checkout/i)}});
  expect(f.launches).toHaveLength(0);
 });
 it("waits when the checkout DB is missing without creating a replacement", async () => {
  const {f, local, placement, project} = await launchGateFixture();
  const file = project.raw.name;
  renameSync(file, `${file}.saved`);
  try {
   expect(await local.start(f.home,placement)).toMatchObject({ok:false,refusal:{code:"start-pending",message:expect.stringMatching(/session data has not arrived/i)}});
   expect(f.launches).toHaveLength(0);
   expect(existsSync(file)).toBe(false);
  } finally { renameSync(`${file}.saved`,file); }
 });
 it.each(["journal", "database", "mapping"] as const)("names the failed %s check instead of waiting for a launch reply", async broken => {
  const {f, local, placement, project} = await launchGateFixture();
  if (broken === "journal") vi.spyOn(f.options.journal,"read").mockImplementation(() => { throw new Error("unreadable journal"); });
  else if (broken === "database") project.exec("ALTER TABLE sessions RENAME TO inaccessible_sessions");
  else f.options.globalDb.exec("DELETE FROM roam_workspace_maps");
  const expected = {journal:["journal-unavailable",/installation journal/i],database:["destination-copy-missing",/checkout database/i],mapping:["repo-unmapped",/workspace mapping/i]} as const;
  expect(await local.start(f.home,placement)).toMatchObject({ok:false,refusal:{code:expected[broken][0],message:expect.stringMatching(expected[broken][1])}});
  expect(f.launches).toHaveLength(0);
 });
 it("treats a busy checkout DB as pending and tries again after the lock is released", async () => {
  const {f, local, placement, project, importSession} = await launchGateFixture();
  expect(await local.activate(f.home,placement)).toMatchObject({ok:true});
  await importSession();
  project.pragma("journal_mode = DELETE");
  const open = dbApi.openDbReadOnly, budgets: number[] = [];
  const observed = vi.spyOn(dbApi,"openDbReadOnly").mockImplementation((file, options) => {
   const db = open(file,options);
   if (file === project.raw.name && db) budgets.push(db.pragma("busy_timeout") as number);
   return db;
  });
  onTestFinished(()=>observed.mockRestore());
  project.exec("BEGIN EXCLUSIVE");
  try {
   const result = await local.start(f.home,placement);
   expect(result).toMatchObject({ok:false,refusal:{code:"start-pending",message:expect.stringMatching(/checkout database is busy/i)}});
   expect(budgets).toEqual([1_000]);
   expect(f.launches).toHaveLength(0);
  } finally { project.exec("ROLLBACK"); }
  const started = await local.start(f.home,placement);
  expect(started,JSON.stringify(started)).toMatchObject({ok:true});
  expect(f.launches).toHaveLength(1);
 }, 40_000); // The regression used SQLite's 30-second busy handler.
 it("retries a forced reassignment with no install record without creating a new origin", async () => {
  const {f,local,placement,sessionRow,importSession} = await launchGateFixture("reassigned");
  expect(await local.activate(f.home,placement)).toMatchObject({ok:true});
  expect(await local.start(f.home,placement)).toMatchObject({ok:false,refusal:{code:"start-pending"}});
  expect(f.launches).toHaveLength(0);
  expect(sessionRow()).toBeUndefined();
  await importSession();
  const started = await local.start(f.home,placement);
  expect(started,JSON.stringify(started)).toMatchObject({ok:true});
  expect(f.launches).toHaveLength(1);
  expect(sessionRow()).toEqual({origin_machine:hub,started_at:1});
 });
 it("clears the stored supervisor refusal after the pending row arrives and Pi starts", async () => {
  const {f,loop,importSession} = await launchGateFixture();
  const refusal = () => readLocal(f.options.globalDb,"relocate-supervisor-refusal",id);
  await loop.tick();
  expect(refusal()).toMatchObject({code:"start-pending"});
  await importSession();
  await loop.tick();
  expect(f.launches).toHaveLength(1);
  expect(refusal()).toBeUndefined();
 });
 it.each(["new","restart"] as const)("starts a %s session without a destination install record on its first pass",async mode=>{
  const {f,loop,report,sessionRow} = await launchGateFixture(mode);
  await loop.tick();
  expect(f.launches).toHaveLength(1);
  expect(sessionRow()).toEqual({origin_machine:box,started_at:2});
  expect(report).not.toHaveBeenCalled();
 });
 it("keeps direct relocate start pending at the readiness deadline while data is missing",async()=>{
  const {f,local,installation,sessionRow,importSession} = await launchGateFixture();
  const p = {...ports(state()), ...local, homes:f.options.homes};
  p.withSession = async (_id,run)=>run();
  const {plan,installed} = installation!;
  p.journal.load = async () => ({plan,installed,captured:null,completed:["commit-home"],terminal:null,result:null});
  p.journal.save = async () => {};
  let enteredConfirm!:()=>void;
  const confirmed = new Promise<void>(resolve=>{enteredConfirm=resolve;});
  p.confirmPending = p.confirm = async (home,placement)=>{
   const result = await local.confirm(home,placement,true);
   enteredConfirm();
   return result;
  };
  vi.useFakeTimers();
  try {
   const pending = relocate({sessionId:id,destinationMachine:box},p,{clock:readyClock,timeoutMs:1_000});
   await confirmed;
   await vi.advanceTimersByTimeAsync(1_000);
   expect(await pending).toMatchObject({ok:false,step:"start-destination",home:f.home,
    refusal:{code:"start-pending",message:expect.stringMatching(/session data has not arrived/i)}});
   expect(f.launches).toHaveLength(0);
   expect(sessionRow()).toBeUndefined();
  } finally { vi.useRealTimers(); }
  await importSession();
  p.confirm = async () => ({ok:true,value:{terminal:"core:t"}});
  expect(await relocate({sessionId:id,destinationMachine:box},p,{clock:readyClock,timeoutMs:1_000}))
   .toMatchObject({ok:true,value:{disposition:"relocated",home:f.home,terminal:"core:t"}});
  expect(f.launches).toHaveLength(1);
  expect(sessionRow()).toEqual({origin_machine:hub,started_at:1});
 });
 it("stops the admitted ordinary pi and waits for its unlabelled native terminal to exit", async () => {
  const f = runtimeFixture(), {moving} = localCheckout(f);
  f.setLock({identity:{pid:42,startIdentity:"pi-42"},bootId:"boot",pendingOperationId:null,pendingFile:null,pendingCoreId:null,operationId:null});
  f.setProbe({kind:"live",pi:true,startIdentity:"pi-42"});
  let terminalExited = false;
  vi.mocked(hcApi.invokeCli).mockImplementation(async (_binary, argv) => {
   if (argv[0] === "ls") return { terminals: argv.includes("--label") ? [] : [
    ...terminalExited ? [] : [{address:"t12",state:"live",agent:"pi"}],
    {address:"t99",state:"live",agent:"pi",pid:99,labels:{}},
    {address:"peer/t12",state:"live",agent:"pi",pid:42,labels:{}},
   ] };
   if (argv[0] === "get" && argv[1] === "t12") return {address:"t12",state:"live",pid:42,labels:{}};
   throw new Error("unexpected native request");
  });
  const signal = f.io.signal, pause = f.io.pause;
  f.io.signal = async (pid, kind) => { await signal(pid, kind); f.setProbe({kind:"absent"}); f.setLock(null); };
  f.io.pause = async ms => { await pause(ms); terminalExited = true; };
  const local = createLocalRuntime(f.options,{...f.io,terminals:createLocalIO(f.options).terminals});
  expect(await local.stop(id,moving)).toEqual({ok:true,value:undefined});
  expect(f.signalled).toEqual([42]);
  expect(terminalExited).toBe(true);
  expect(await local.owner(id)).toEqual({kind:"free"});
 });
 it("reports an unrelated unlabelled pi in the same checkout without stopping it", async () => {
  const f = runtimeFixture(), {moving,placement} = localCheckout(f);
  const child = spawn(process.execPath,["-e",`
   process.title = "pi";
   process.once("message", () => process.exit(0));
   process.send("ready");
  `],{cwd:placement.cwd,stdio:["ignore","ignore","ignore","ipc"]});
  const exited = once(child,"exit");
  try {
   const [ready] = await Promise.race([once(child,"message"),exited]);
   expect(ready).toBe("ready");
   f.setLock({identity:{pid:42,startIdentity:"pi-42"},bootId:"boot",pendingOperationId:null,pendingFile:null,pendingCoreId:null,operationId:null});
   f.setProbe({kind:"live",pi:true,startIdentity:"pi-42"});
   let stopped = false;
   vi.mocked(hcApi.invokeCli).mockImplementation(async (_binary, argv) => {
    const terminal = {address:"t12",state:"live",agent:"pi",pid:42,labels:{}};
    if (argv[0] === "ls") return {terminals: argv.includes("--label") || stopped ? [] : [terminal]};
    if (argv[0] === "get" && argv[1] === "t12" && !stopped) return terminal;
    throw new Error("unexpected native request");
   });
   const signal = f.io.signal;
   f.io.signal = async (pid, kind) => { await signal(pid, kind); stopped = true; f.setProbe({kind:"absent"}); f.setLock(null); };
   const native = createLocalIO(f.options);
   const local = createLocalRuntime(f.options,{...f.io,terminals:native.terminals,writerBlockers:native.writerBlockers});
   expect(await local.stop(id,moving)).toMatchObject({ok:false,refusal:{code:"session-busy",message:expect.stringContaining(`PID ${child.pid} (pi)`)}});
   expect(f.signalled).toEqual([42]);
   expect(child.exitCode).toBeNull();
  } finally {
   if (child.connected) child.send("exit");
   await exited;
  }
 });
 it.each([{pid:43,pendingOperationId:null},{pid:42,pendingOperationId:"pending-launch"}])(
  "does not stop an unlabelled terminal with a mismatched pid or pending lock (%j)", async ({pid,pendingOperationId}) => {
   const f = runtimeFixture(), {moving} = localCheckout(f);
   f.setLock({identity:{pid:42,startIdentity:"pi-42"},bootId:"boot",pendingOperationId,pendingFile:null,pendingCoreId:null,operationId:null});
   f.setProbe({kind:"live",pi:true,startIdentity:"pi-42"});
   f.setTerminals([{terminal:"t12",state:"live",pid}]);
   const local = createLocalRuntime(f.options,f.io);
   expect(await local.stop(id,moving)).toMatchObject({ok:false,refusal:{code:"session-busy"}});
   expect(f.signalled).toEqual([]);
  });
 it.each(["open transcript", "idle transcript", "other session's lock"])("checks a checkout Pi before stopping or starting: %s", async mode => {
  const f = runtimeFixture();
  const {file, placement, moving} = localCheckout(f);
  const child = spawn(process.execPath, ["-e", `
    const fs = require("node:fs");
    const [file, mode] = process.argv.slice(1);
    process.title = "pi";
    const fd = mode === "other session's lock" ? null : fs.openSync(file, "a");
    if (mode === "idle transcript") fs.closeSync(fd);
    const exit = () => { if (mode === "open transcript") fs.closeSync(fd); process.exit(0); };
    process.once("message", exit);
    process.once("disconnect", exit);
    process.send("ready");
  `, file, mode], {cwd: placement.cwd, stdio: ["ignore", "ignore", "ignore", "ipc"]});
  const exited = once(child, "exit");
  let otherLock: IdLockHandle | undefined;
  try {
   const [ready] = await Promise.race([once(child, "message"), exited]);
   expect(ready).toBe("ready");
   if (mode === "other session's lock") {
    const pid = child.pid!;
    otherLock = await claimIdLock(join(f.options.root,"herdr"),"other-session",{pid,startIdentity:handoff.processStartIdentity(pid)!},async()=>({kind:"unknown"}));
   }
   const native = createLocalIO(f.options);
   const local = createLocalRuntime(f.options, otherLock ? {...native, launch: f.io.launch} : {...native, pause: f.io.pause});
   const stopped = await local.stop(id, moving);
   expect(child.exitCode).toBeNull();
   if (otherLock) {
    expect(stopped).toEqual({ok: true, value: undefined});
    expect(await local.owner(id)).toEqual({kind: "free"});
    f.options.homes.read = async () => f.home;
    expect(await local.start(f.home, placement)).toEqual({ok: true, value: {terminal: "core:t"}});
    expect(f.launches).toHaveLength(1);
    return;
   }
   expect(stopped).toMatchObject({ok: false, refusal: {code: "session-busy",
    message: expect.stringContaining(`PID ${child.pid} (pi)`), nextStep: "Close these, then rerun relocate."}});
   expect(await local.owner(id)).toEqual({kind: "unknown"});
   f.options.homes.read = async () => f.home;
   const started = await local.start(f.home, placement);
   expect(started).toMatchObject({ok: false, refusal: {code: "session-busy"}});
   const checkoutScope = {refusal:{message:expect.stringMatching(/close or \/reload each listed pi/i)}};
   expect(stopped).toMatchObject(checkoutScope);
   expect(started).toMatchObject(checkoutScope);
  } finally {
   if (child.connected) child.send("exit");
   await exited;
   await otherLock?.release();
  }
 });
 it("blocks departure and launch while the ordinary store has a live subagent run", async () => {
  const f = runtimeFixture(), {moving, file, placement} = localCheckout(f);
  const runs = createReplica("worktree", box); fixtures.push(runs);
  f.options.globalDb.prepare("INSERT INTO roam_workspace_maps (repo_key,workspace_id,path) VALUES ('fixture-repo','fixture-workspace',?)").run(f.options.root);
  writeLocal(f.options.globalDb, "mapping-redirect", runs.storeKey, runs.db.raw.name);
  recordLocation(f.options.globalDb, {sessionId: id, stores: ["global", runs.storeKey], home: moving, file, cwd: f.options.root});
  const scan = vi.spyOn(localProcesses,"locklessPiInCheckout").mockResolvedValue([]);
  vi.spyOn(handoff,"processStartIdentity").mockImplementation(pid => pid === 4242 ? "run-birth" : null);
  runs.db.prepare("INSERT INTO runs (id,session_id,agent,status,pid,pid_start_time) VALUES ('run-a',?,'worker','running',4242,'run-birth')").run(id);
  const local = createLocalRuntime(f.options);
  const busy = {ok: false, refusal: {code: "session-busy", message: expect.stringContaining("PID 4242 (pi; this session)"), nextStep: "Close these, then rerun relocate."}};
  expect(await local.stop(id, moving)).toMatchObject(busy);
  f.options.homes.read = async () => f.home;
  expect(await local.start(f.home, {...placement, stores: ["global", runs.storeKey]})).toMatchObject(busy);
  scan.mockResolvedValueOnce(["PID 4242 (pi)"]);
  const overlapping = await local.start(f.home, {...placement, stores: ["global", runs.storeKey]});
  expect(overlapping).toMatchObject(busy);
  if (!overlapping.ok) expect(overlapping.refusal.message.match(/PID 4242\b/g)).toHaveLength(1);
  f.options.homes.read = async () => moving;
  runs.db.prepare("UPDATE runs SET status='done' WHERE id='run-a'").run();
  expect(await local.stop(id, moving)).toEqual({ok: true, value: undefined});
 });
 it("looks again after Stop when one check could not be made, and names the reason if it stays", async () => {
  const f = runtimeFixture(), {placement} = localCheckout(f); let failures = 2, blocked = false;
  f.io.writerBlockers = async () => { if (failures-- > 0) throw new Error("fixture inventory"); return blocked ? ["background job job-a"] : []; };
  const { repoKey: _repo, workspaceId: _workspace, repository: _repository, ...rest } = placement;
  const capture = {...rest, version: 1 as const, logicalPath: null, nativeOrigin: null,
   stores: ["worktree:repo:workspace", "repo:repo"] as unknown as PlacementV1["stores"]};
  const local = createLocalRuntime(f.options, f.io), log = vi.spyOn(process.stderr, "write").mockReturnValue(true);
  try {
   expect(await local.owner(id, capture)).toEqual({kind: "free"});
   expect(log.mock.calls).toEqual([[expect.stringMatching(new RegExp(`${id}.*fixture inventory`))]]);
  } finally { log.mockRestore(); }
  // Named work of the session itself is an answer, not a failed check.
  failures = 1; blocked = true;
  expect(await local.owner(id, capture)).toEqual({kind: "unknown", blockers: ["background job job-a"]});
  failures = Infinity;
  expect(await local.owner(id, capture)).toEqual({kind: "unknown", blockers: [expect.stringContaining("fixture inventory")]});
  // A Pi that takes the session during the wait is its owner, not a passing state.
  f.io.pause = async () => { f.setLock({identity:{pid:42,startIdentity:"pi-42"},bootId:"boot",pendingOperationId:null,pendingFile:null,pendingCoreId:null,operationId:null}); f.setProbe({kind:"live",startIdentity:"pi-42",pi:true}); };
  expect(await local.owner(id, capture)).toEqual({kind: "live", pid: 42, terminal: null});
 });
 it("looks again when another pi is only starting or exiting in the same folder", async () => {
  const f = runtimeFixture(), {moving, placement} = localCheckout(f); let sightings = 2, looks = 0, blocker = "PID 4242 (pi)";
  f.io.writerBlockers = async () => { looks++; return sightings-- > 0 ? [blocker] : []; };
  const local = createLocalRuntime(f.options, f.io);
  const { repoKey: _repo, workspaceId: _workspace, repository: _repository, ...rest } = placement;
  const capture = {...rest, version: 1 as const, logicalPath: null, nativeOrigin: null,
   stores: ["worktree:repo:workspace", "repo:repo"] as unknown as PlacementV1["stores"]};
  expect(await local.stop(id, moving)).toEqual({ok: true, value: undefined});
  sightings = 2;
  expect(await local.owner(id, capture)).toEqual({kind: "free"});
  sightings = Infinity;
  expect(await local.owner(id, capture)).toEqual({kind: "unknown", blockers: ["PID 4242 (pi)"]});
  expect(await local.stop(id, moving)).toMatchObject({ok: false, refusal: {code: "session-busy", message: expect.stringContaining("PID 4242 (pi)")}});
  const looksFor = async (name: string, run: () => Promise<unknown>) => { looks = 0; blocker = name; await run(); return looks; };
  expect(await looksFor("background job job-a", () => local.stop(id, moving))).toBe(1);
  expect(await looksFor("PID 4242 (pi; working folder unavailable)", () => local.stop(id, moving))).toBeGreaterThan(1);
  // The supervisor stops sessions that moved away again on every sweep, so it must not wait.
  f.options.homes.read = async () => ({...f.home, machineId: hub});
  expect(await looksFor("PID 4242 (pi)", () => local.stop(id))).toBe(1);
 });
 it("starts locally with its live detached job but still refuses to move it away", async () => {
  const f = runtimeFixture(), {moving, placement} = localCheckout(f);
  const dir = join(f.options.root, ".spider", "scratch", "bg", "job-a");
  mkdirSync(dir, {recursive: true});
  vi.spyOn(localProcesses,"locklessPiInCheckout").mockResolvedValue([]);
  vi.spyOn(handoff,"processStartIdentity").mockImplementation(pid => pid === 4242 ? "job-birth" : null);
  writeFileSync(join(dir, "job.json"), JSON.stringify({schema: 1, id: "job-a", cwd: f.options.root, ownerSessionId: id,
   argv: ["node", "fixture.cjs"], childPid: 4242, childStartIdentity: "job-birth"}));
  const native = createLocalIO(f.options);
  let guardError: unknown;
  const local = createLocalRuntime(f.options, {...f.io, writerBlockers: native.writerBlockers, fileLease: async () => null,
   async launch(request, beforeSpawn) { try { await beforeSpawn?.(); } catch (error) { guardError = error; throw error; } f.launches.push(request); return {terminal:"core:t"}; }});
  expect(await local.stop(id, moving)).toMatchObject({ok:false, refusal:{code:"session-busy", message:expect.stringContaining("job-a")}});
  const bg = dirname(dir);
  mkdirSync(join(bg, "damaged", "job.json"), {recursive:true});
  mkdirSync(join(bg, "other"));
  writeFileSync(join(bg, "other", "job.json"), JSON.stringify({schema:1, id:"other", cwd:f.options.root, ownerSessionId:"other", argv:["node"]}));
  symlinkSync("missing", join(bg, "link"));
  f.options.homes.read = async () => f.home;
  writeFileSync(placement.file, [
   {type:"session", version:3, id, cwd:placement.cwd, timestamp:"2000-01-01T00:00:00Z"},
   {type:"message", id:"entry", parentId:null, timestamp:"2000-01-01T00:00:00Z", message:{role:"user", content:[{type:"text",text:"fixture"}]}},
  ].map(row => JSON.stringify(row)).join("\n") + "\n");
  const result = await local.start(f.home, placement);
  expect(guardError).toBeUndefined();
  expect(result).toEqual({ok:true, value:{terminal:"core:t"}});
  expect(f.launches).toHaveLength(1);
 });
 it("does not report a session stopped while a background exec may still be live", async () => {
  const f = runtimeFixture(), {moving} = localCheckout(f);
  const dir = join(f.options.root, ".spider", "scratch", "bg", "job-a");
  mkdirSync(dir, {recursive: true});
  vi.spyOn(localProcesses,"locklessPiInCheckout").mockResolvedValue([]);
  let running = true;
  vi.spyOn(handoff,"processStartIdentity").mockImplementation(pid => running && pid === 4242 ? "job-birth" : null);
  writeFileSync(join(dir, "job.json"), JSON.stringify({schema: 1, id: "job-a", cwd: f.options.root, ownerSessionId: id,
   argv: ["node", "fixture.cjs"], childPid: 4242, childStartIdentity: "job-birth"}));
  const local = createLocalRuntime(f.options);
  expect(await local.stop(id, moving)).toMatchObject({ok: false, refusal: {code: "session-busy", message: expect.stringContaining("job-a")}});
  running = false;
  writeFileSync(join(dir, "exit.json"), JSON.stringify({schema: 1, state: "exited", exitCode: 0, signal: null}));
  expect(await local.stop(id, moving)).toEqual({ok: true, value: undefined});
 });
 it("refuses retryable seed rollback without calling the seeder again", async () => {
  const f = runtimeFixture(), tree = createReplica("worktree",box); fixtures.push(tree);
  f.options.globalDb.prepare("INSERT INTO roam_repo_maps (repo_key,path,worktree_command_json) VALUES ('fixture-repo',?,NULL)").run(tree.root);
  f.options.globalDb.prepare("INSERT INTO roam_workspace_maps (repo_key,workspace_id,path) VALUES ('fixture-repo','fixture-workspace',?)").run(tree.root);
  writeLocal(f.options.globalDb,"mapping-redirect",tree.storeKey,tree.db.raw.name);
  tree.db.prepare("INSERT INTO runs (id,session_id,agent,status,task) VALUES ('busy-run',?,'worker','running',?)").run(id,"x".repeat(16*1024*1024+1));
  const placement = {...f.placement,repoKey:"fixture-repo",workspaceId:"fixture-workspace",stores:[tree.storeKey]};
  const realSeed = seedApi.seedSession;
  let retriable = false;
  vi.spyOn(seedApi,"seedSession").mockImplementation((...args) => {
   if (retriable) throw new Error("the synchronous loop called a rolled-back seed again");
   const seeded = realSeed(...args);
   retriable = seeded.retryable === true;
   return seeded;
  });
  await expect(seedLocalPlacement(placement,f.home.epoch,f.options)).rejects.toMatchObject({code:"session-busy"});
  expect(retriable).toBe(true);
  expect(tree.db.prepare("SELECT * FROM roam_seed_progress").all()).toEqual([]);
 });
 it("resumed pi does not inherit worker or offline execution context",()=>{
  const env=localLaunchEnvironment({PATH:"/local/bin",PI_SUBAGENT_CHILD:"1",PI_SPIDER_SESSION:"old",PI_OFFLINE:"1",SPIDER_GLOBAL_ROOT:"/old",SPIDER_SUBAGENT_ID:"old",NODE_OPTIONS:"--inspect",HC_TERMINAL_ID:"remote",AUTH_TOKEN:"local-auth"});
  expect(env.PI_SUBAGENT_CHILD).toBe("0");
  expect(env.PI_SPIDER_SESSION).toBeUndefined();expect(env.PI_OFFLINE).toBeUndefined();
  expect(env.SPIDER_SUBAGENT_ID).toBeUndefined();expect(env.SPIDER_GLOBAL_ROOT).toBeUndefined();
  expect(env.NODE_OPTIONS).toBeUndefined();expect(env.HC_TERMINAL_ID).toBeUndefined();
  expect(env.AUTH_TOKEN).toBe("local-auth");expect(env.PI_CODING_AGENT_DIR).toBeTruthy();
 });
 it("uses the configured hc binary and keeps the service's pinned core", async () => {
  const f = runtimeFixture(), root = f.options.root, binary = join(root,"bin","hc");
  mkdirSync(join(root,"herdr"));
  writeFileSync(join(root,"herdr","config.json"), JSON.stringify({mode:"core-only",core:{binary,config:join(root,"core.toml")},
   globalRoot:root,agentDirectory:join(root,"agent"),shellRc:join(root,"shell.rc"),machines:[]}));
  vi.stubEnv("SPIDER_ROAM_HC",undefined);
  vi.stubEnv("PI_CODING_AGENT_DIR",undefined);
  vi.stubEnv("HC_SESSION","work");
  vi.stubEnv("HC_SOCKET",join(root,"work.sock"));
  vi.stubEnv("HC_TERMINAL_ID","foreign:terminal");
  const calls = vi.spyOn(hcApi,"invokeCli").mockResolvedValue({terminals:[]});
  await createLocalIO(f.options).terminals(id);
  expect(calls.mock.calls[0][0]).toBe(binary);
  expect(calls.mock.calls[0][2]).toMatchObject({HC_SESSION:"work",HC_SOCKET:join(root,"work.sock"),PI_CODING_AGENT_DIR:join(root,"agent")});
  expect(calls.mock.calls[0][2].HC_TERMINAL_ID).toBeUndefined();
 });
 it("resolves live process identity from terminal details when summaries omit pid",async()=>{
  const f=runtimeFixture();
  vi.spyOn(hcApi,"invokeCli").mockImplementation(async(_binary,argv)=>{
    if(argv[0]==="ls")return {terminals:[{address:"core:t",state:"live",agent:"pi"}]};
    if(argv[0]==="get" && argv[1]==="core:t")return {address:"core:t",state:"live",pid:42};
    throw new Error("unexpected native request");
  });
  expect(await createLocalIO(f.options).terminals(id)).toEqual([{terminal:"core:t",state:"live",pid:42}]);
 });
 it("verifies Spider ownership from terminal details even if the summary supplies a pid", async () => {
  const f = runtimeFixture();
  vi.spyOn(hcApi,"invokeCli").mockImplementation(async (_binary,argv) => argv[0] === "ls"
   ? {terminals:[{address:"core:t",state:"live",pid:42}]}
   : {address:"core:t",state:"live",pid:42,labels:{"spider.kind":"session","spider.session":id,"spider.machine":box,"spider.roam.epoch":"3"}});
  expect(await createLocalIO(f.options).terminals(id)).toEqual([{terminal:"core:t",state:"live",pid:42,owned:true}]);
 });
 it("does not mark a legacy launch as owned by v0", async () => {
  const f = runtimeFixture();
  vi.spyOn(hcApi,"invokeCli").mockImplementation(async (_binary,argv) => argv[0] === "ls"
   ? {terminals:[{address:"core:t",state:"live",pid:42}]}
   : {address:"core:t",state:"live",pid:42,labels:{"spider.kind":"session","spider.session":id,"spider.machine":box,"spider.roam.epoch":"3","spider.roam.operation":"legacy"}});
  expect(await createLocalIO(f.options).terminals(id)).toEqual([{terminal:"core:t",state:"live",pid:42}]);
 });
 it.each([{address:"other:t",state:"live",pid:42},{address:"core:t",state:"live",pid:-1},{address:"core:t",state:"finished",pid:42}])("refuses changed live terminal details %j",async detail=>{
  const f=runtimeFixture();
  vi.spyOn(hcApi,"invokeCli").mockImplementation(async(_binary,argv)=>argv[0]==="ls"?{terminals:[{address:"core:t",state:"live"}]}:detail);
  await expect(createLocalIO(f.options).terminals(id)).rejects.toThrow();
 });
 it("accepts a matching finished detail when the compact list still shows live", async () => {
  const f = runtimeFixture();
  vi.spyOn(hcApi,"invokeCli").mockImplementation(async (_binary,argv) => argv[0] === "ls"
   ? {terminals:[{address:"core:t",state:"live",pid:42}]}
   : {address:"core:t",state:"finished",reason:"exited",exit_code:0});
  expect(await createLocalIO(f.options).terminals(id)).toEqual([{terminal:"core:t",state:"finished",pid:null}]);
 });
 it("accepts native signal exits and ignores remote terminal summaries",async()=>{
  const f=runtimeFixture();
  vi.spyOn(hcApi,"invokeCli").mockResolvedValue({terminals:[{address:"t7",state:"finished",reason:"exited",signal:15},{address:"peer/t1",state:"live"}]});
  expect(await createLocalIO(f.options).terminals(id)).toEqual([{terminal:"t7",state:"finished",pid:null}]);
 });
 it.each(["shell", "starting Pi", "shell with Pi child", "shell with admitted Pi"] as const)("checks a restored label during move: %s", async mode => {
  const f = runtimeFixture(), {moving} = localCheckout(f);
  const labels = {"spider.kind":"session","spider.session":id,"spider.machine":box,"spider.roam.epoch":"3"};
  vi.mocked(hcApi.invokeCli).mockImplementation(async (_binary, argv) => argv[0] === "ls"
   ? {terminals:[{address:"restored",state:"live",pid:42,labels}]}
   : {address:"restored",identity:"same-terminal",state:"live",pid:42,keep:true,foreground:{name:"bash"},labels,cwd:f.options.root,
     argv:mode === "starting Pi" ? ["pi","--session",join(f.options.root,"ordinary.jsonl")] : ["/bin/bash"]});
  f.io.terminals = createLocalIO(f.options).terminals;
  let childLive = mode === "shell with Pi child" || mode === "shell with admitted Pi";
  f.io.probe = async pid => pid === 42 ? {kind:"live",startIdentity:"shell",pi:false} : childLive && pid === 43
   ? {kind:"live",startIdentity:"child-pi",pi:true} : {kind:"absent"};
  f.io.tree = async pid => ({descendants:pid === 42 && childLive ? [{pid:43,startIdentity:"child-pi",command:"pi"}] : [],groups:[]});
  if (mode === "shell with admitted Pi") {
   f.setLock({identity:{pid:43,startIdentity:"child-pi"},bootId:"boot",pendingOperationId:null,pendingFile:null,pendingCoreId:null,operationId:null});
   f.io.signal = async pid => { f.signalled.push(pid); if (pid === 43) { childLive = false; f.setLock(null); } };
  }
  const result = await createLocalRuntime(f.options,f.io).stop(id,moving);
  if (mode === "shell" || mode === "shell with admitted Pi") expect(result).toEqual({ok:true,value:undefined});
  else expect(result).toMatchObject({ok:false,refusal:{code:"session-busy"}});
  expect(f.signalled).toEqual(mode === "shell with admitted Pi" ? [43] : []);
 });
 it.each([false,true])("unknown terminal state only fences its own session (related=%s)", async related => {
  const f = runtimeFixture();
  vi.spyOn(hcApi,"invokeCli").mockResolvedValue({terminals:[{address:"t7",state:"future-state",pid:42,
   labels:{"spider.session":related ? id : "another-session"}}]});
  f.io.terminals = createLocalIO(f.options).terminals;
  expect(await createLocalRuntime(f.options,f.io).owner(id)).toEqual({kind:related ? "unknown" : "free"});
 });
 it("does not let a finished core-restart terminal block ownership checks", async () => {
  const f = runtimeFixture();
  const {moving} = localCheckout(f);
  vi.mocked(hcApi.invokeCli).mockResolvedValue({terminals:[{address:"t7",state:"finished",reason:"stopped_by_restart",exit_code:null,signal:null}]});
  const local = createLocalRuntime(f.options,{...f.io,terminals:createLocalIO(f.options).terminals});
  expect(await local.owner(id)).toEqual({kind:"free"});
  expect(await local.stop(id,moving)).toEqual({ok:true,value:undefined});
 });
 it.each([0,-1,1.5])("rejects an invalid native exit signal %s",async signal=>{
  const f=runtimeFixture();
  vi.spyOn(hcApi,"invokeCli").mockResolvedValue({terminals:[{address:"t7",state:"finished",reason:"exited",signal}]});
  await expect(createLocalIO(f.options).terminals(id)).rejects.toThrow();
 });
 it("bounds a move's uncooperative placement lookup by the remaining control allowance", async () => {
  const f=runtimeFixture(), pi=join(f.options.root,"pi"); writeFileSync(pi,"#!/bin/sh\n",{mode:0o700});
  vi.stubEnv("SPIDER_ROAM_PI",pi);
  f.options.limits = {...f.options.limits, controlMs:4_000};
  vi.useFakeTimers({toFake:["Date","performance","setTimeout","clearTimeout"]});
  onTestFinished(() => { vi.useRealTimers(); });
  vi.spyOn(hcApi,"observeCoreIdentity").mockImplementation(async()=>{
   await vi.advanceTimersByTimeAsync(1_500);
   return {coreId:"selected",sessionNamespace:"selected",socket:"/selected.sock"} as CoreIdentity;
  });
  const entered = deferred(), completed = deferred(), late = placementAnswer();
  let signal: AbortSignal | undefined;
  const original = launcherApi.createLocalExactHc;
  vi.spyOn(launcherApi,"createLocalExactHc").mockImplementation(input=>({...original(input),
   placementLabels: async (_id, received) => { signal=received; entered.resolve(); const labels=await late.promise; completed.resolve(); return labels; },
  }));
  const runs:string[][]=[];
  vi.spyOn(hcApi,"invokeCli").mockImplementation(async (_binary,argv)=>{if(argv[0]==="ls")return {terminals:[]}; runs.push([...argv]);return {address:"selected:t"};});
  const pending=createLocalIO(f.options).launch({home:f.home,placement:f.placement});
  try {
   await entered.promise;
   await vi.advanceTimersByTimeAsync(2_499);
   expect(signal?.aborted).toBe(false); expect(runs).toHaveLength(0);
   await vi.advanceTimersByTimeAsync(1);
   expect(signal?.aborted).toBe(true);
   expect(await pending).toEqual({terminal:"selected:t"});
   expect(runs).toHaveLength(1);
   expect(runs[0].filter((_value,index,all)=>all[index-1]==="--label")).toEqual([...movedLabels,"spider.kind=session",`spider.session=${id}`,`spider.machine=${box}`,"spider.roam.epoch=3"]);
   late.resolve({"herdr.space":"late","herdr.tab":"late"});
   await completed.promise;
   expect(runs).toHaveLength(1);
  } finally {
   late.resolve({"herdr.space":"late","herdr.tab":"late"});
   await pending.catch(()=>{});
   if (signal) await completed.promise;
  }
 });
 it("starts before the readiness deadline when placement lookup hangs near it", async () => {
  const {f,local,placement,importSession} = await launchGateFixture();
  expect(await local.activate(f.home,placement)).toEqual({ok:true,value:undefined});
  const pi=join(f.options.root,"pi"); writeFileSync(pi,"#!/bin/sh\n",{mode:0o700});
  vi.stubEnv("SPIDER_ROAM_PI",pi);
  vi.useFakeTimers({toFake:["Date","performance","setTimeout","clearTimeout","setInterval","clearInterval"]});
  onTestFinished(()=>{vi.useRealTimers();});
  f.options.clock={...readyClock,now:()=>Date.now()};
  f.options.limits={...f.options.limits,readyMs:5_000,controlMs:10_000};
  const watching=deferred(); let notice!:()=>void;
  const silent=vi.spyOn(nodeFs,"watch").mockImplementation(((_dir:unknown,_opts:unknown,listener:(event:"change",file:null)=>void)=>{
   notice=()=>listener("change",null); watching.resolve();
   return Object.assign(new EventEmitter(),{close(){}});
  }) as unknown as typeof nodeFs.watch);
  syncBuiltinESMExports();
  onTestFinished(()=>{silent.mockRestore();syncBuiltinESMExports();});
  vi.spyOn(hcApi,"observeCoreIdentity").mockImplementation(async()=>{
   await vi.advanceTimersByTimeAsync(4_200);
   return {coreId:"selected",sessionNamespace:"selected",socket:"/selected.sock"} as CoreIdentity;
  });
  const entered=deferred(), answer=placementAnswer(); let signal:AbortSignal | undefined;
  const original=launcherApi.createLocalExactHc;
  vi.spyOn(launcherApi,"createLocalExactHc").mockImplementation(input=>({...original(input),placementLabels:async(_id,received)=>{
   signal=received; entered.resolve(); return answer.promise;
  }}));
  const runs:string[][]=[];
  vi.spyOn(hcApi,"invokeCli").mockImplementation(async(_binary,argv)=>{if(argv[0]==="ls")return {terminals:[]}; runs.push([...argv]);return {address:"selected:t"};});
  f.io.fileLease=async()=>null;
  f.io.launch=createLocalIO(f.options).launch;
  const pending=local.start(f.home,placement,{waitForSessionRow:true});
  try {
   await watching.promise;
   await importSession(); notice();
   await entered.promise;
   await vi.advanceTimersByTimeAsync(300);
   expect(signal?.aborted).toBe(true);
   expect(await pending).toEqual({ok:true,value:{terminal:"selected:t"}});
   expect(runs).toHaveLength(1);
  } finally { answer.resolve({}); await pending; }
 });
 it("skips the placement lookup when core observation spends the control allowance", async () => {
  const f=runtimeFixture(), pi=join(f.options.root,"pi"); writeFileSync(pi,"#!/bin/sh\n",{mode:0o700});
  vi.stubEnv("SPIDER_ROAM_PI",pi);
  f.options.limits={...f.options.limits,controlMs:4_000};
  vi.useFakeTimers({toFake:["Date","performance","setTimeout","clearTimeout"]});
  onTestFinished(()=>{vi.useRealTimers();});
  vi.spyOn(hcApi,"observeCoreIdentity").mockImplementation(async()=>{
   await vi.advanceTimersByTimeAsync(4_000);
   return {coreId:"selected",sessionNamespace:"selected",socket:"/selected.sock"} as CoreIdentity;
  });
  let lookups=0;
  const original=launcherApi.createLocalExactHc;
  vi.spyOn(launcherApi,"createLocalExactHc").mockImplementation(input=>({...original(input),placementLabels:async()=>{
   lookups++; return {"herdr.space":"sp-1","herdr.tab":"tb-1"};
  }}));
  const runs:string[][]=[];
  vi.spyOn(hcApi,"invokeCli").mockImplementation(async(_binary,argv)=>{if(argv[0]==="ls")return {terminals:[]}; runs.push([...argv]);return {address:"selected:t"};});
  expect(await createLocalIO(f.options).launch({home:f.home,placement:f.placement})).toEqual({terminal:"selected:t"});
  expect(lookups).toBe(0);
  expect(runs).toHaveLength(1);
  expect(runs[0].filter((_value,index,all)=>all[index-1]==="--label")).toEqual([...movedLabels,"spider.kind=session",`spider.session=${id}`,`spider.machine=${box}`,"spider.roam.epoch=3"]);
 });
 it.each([
  [{"herdr.space":"sp-1","herdr.tab":"tb-1","herdr.close":"park","herdr.seen":"0","spider.machine":"forged.invalid"}, ["herdr.space=sp-1","herdr.tab=tb-1","herdr.close=park"]],
  [{"herdr.space":"../unsafe","herdr.tab":"tb-1","herdr.close":"kill","extra":"value"}, movedLabels],
  [{"herdr.space":"sp-1","herdr.tab":"tb-1","herdr.close":"unsafe"}, ["herdr.space=sp-1","herdr.tab=tb-1"]],
 ] as const)("filters untrusted move placement before native launch %#", async (labels, expected) => {
  const f=runtimeFixture(), pi=join(f.options.root,"pi"); writeFileSync(pi,"#!/bin/sh\n",{mode:0o700});
  vi.stubEnv("SPIDER_ROAM_PI",pi);
  vi.spyOn(hcApi,"observeCoreIdentity").mockResolvedValue({coreId:"selected",sessionNamespace:"selected",socket:"/selected.sock"} as CoreIdentity);
  const original=launcherApi.createLocalExactHc;
  vi.spyOn(launcherApi,"createLocalExactHc").mockImplementation(input=>({...original(input),placementLabels:async()=>labels}));
  const runs:string[][]=[];
  vi.spyOn(hcApi,"invokeCli").mockImplementation(async(_binary,argv)=>{if(argv[0]==="ls")return {terminals:[]}; runs.push([...argv]);return {address:"selected:t"};});
  expect(await createLocalIO(f.options).launch({home:f.home,placement:f.placement})).toEqual({terminal:"selected:t"});
  expect(runs).toHaveLength(1);
  expect(runs[0].filter((_value,index,all)=>all[index-1]==="--label")).toEqual([...expected,"spider.kind=session",`spider.session=${id}`,`spider.machine=${box}`,"spider.roam.epoch=3"]);
 });
 it.each(["owner lock", "changed home"] as const)("rechecks %s after the placement wait before spawning", async change => {
  const {f,local,placement}=await launchGateFixture("new");
  const pi=join(f.options.root,"pi"); writeFileSync(pi,"#!/bin/sh\n",{mode:0o700});
  vi.stubEnv("SPIDER_ROAM_PI",pi);
  vi.spyOn(hcApi,"observeCoreIdentity").mockResolvedValue({coreId:"selected",sessionNamespace:"selected",socket:"/selected.sock"} as CoreIdentity);
  const entered=deferred(), answer=placementAnswer();
  const original=launcherApi.createLocalExactHc;
  vi.spyOn(launcherApi,"createLocalExactHc").mockImplementation(input=>({...original(input),placementLabels:async()=>{entered.resolve();return answer.promise;}}));
  const runs:string[][]=[];
  vi.spyOn(hcApi,"invokeCli").mockImplementation(async(_binary,argv)=>{if(argv[0]==="ls")return {terminals:[]}; runs.push([...argv]);return {address:"selected:t"};});
  f.io.fileLease=async()=>null;
  f.io.launch=createLocalIO(f.options).launch;
  const pending=local.start(f.home,placement);
  onTestFinished(()=>{answer.resolve({});});
  await entered.promise;
  if (change === "owner lock") claimFixtureLock(f); else f.options.homes.read=async()=>({...f.home,epoch:f.home.epoch+1});
  answer.resolve({"herdr.space":"sp-1","herdr.tab":"tb-1"});
  expect(await pending).toMatchObject({ok:false});
  expect(runs).toHaveLength(0);
  if (change === "owner lock") expect(await f.io.inspect(id)).toMatchObject({identity:{pid:42,startIdentity:"pi-42"}});
 });
 it("detached exact-file launch carries the previous terminal's placement under the roam labels",async()=>{
  const f=runtimeFixture(),pi=join(f.options.root,"pi");writeFileSync(pi,"#!/bin/sh\n",{mode:0o700});
  vi.stubEnv("SPIDER_ROAM_PI",pi);
  vi.spyOn(hcApi,"observeCoreIdentity").mockResolvedValue({coreId:"selected",sessionNamespace:"selected",socket:"/selected.sock"} as CoreIdentity);
  const previous={address:"t7",state:"finished",reason:"exited",exit_code:0,created_ms:5,labels:{"spider.kind":"session","spider.session":id,"spider.roam.epoch":"1","herdr.space":"sp-1","herdr.tab":"tb-1","herdr.close":"park","herdr.seen":"0"}};
  const runs:string[][]=[];
  vi.spyOn(hcApi,"invokeCli").mockImplementation(async(_binary,argv)=>{
   if(argv[0]==="ls")return {terminals:[{address:"t7",state:"finished"}]};
   if(argv[0]==="get")return previous;
   runs.push([...argv]);return {address:"selected:t"};});
  expect(await createLocalIO(f.options).launch({home:f.home,placement:f.placement})).toEqual({terminal:"selected:t"});
  expect(runs).toHaveLength(1);
  expect(runs[0].filter((_value,index,all)=>all[index-1]==="--label")).toEqual(["herdr.space=sp-1","herdr.tab=tb-1","herdr.close=park","spider.kind=session",`spider.session=${id}`,`spider.machine=${box}`,"spider.roam.epoch=3"]);
 });
 it("gives a moved session without a known place stable placement labels",async()=>{
  const f=runtimeFixture(),pi=join(f.options.root,"pi");writeFileSync(pi,"#!/bin/sh\n",{mode:0o700});
  vi.stubEnv("SPIDER_ROAM_PI",pi);
  vi.spyOn(hcApi,"observeCoreIdentity").mockResolvedValue({coreId:"selected",sessionNamespace:"selected",socket:"/selected.sock"} as CoreIdentity);
  const runs:string[][]=[];
  vi.spyOn(hcApi,"invokeCli").mockImplementation(async(_binary,argv)=>{
   if(argv[0]==="ls")return {terminals:[]};
   if(argv[0]==="run"){runs.push([...argv]);return {address:"selected:t"};}
   throw new Error("unexpected hc call");
  });
  await createLocalIO(f.options).launch({home:f.home,placement:f.placement});
  expect(runs).toHaveLength(1);
  expect(runs[0]).toEqual(expect.arrayContaining(movedLabels));
  expect(selectPlacementLabels(id,[{labels:{...movedPlace,"spider.kind":"session","spider.session":id}}])).toEqual(movedPlace);
  expect(readLocal(f.options.globalDb,"herdr-placement",id)).toEqual(movedPlace);
  // Recompute without the cache, as after a lost cache write or launch reply.
  writeLocal(f.options.globalDb,"herdr-placement",id,undefined);
  await createLocalIO(f.options).launch({home:f.home,placement:f.placement});
  expect(runs).toHaveLength(2);
  expect(runs[1]).toEqual(expect.arrayContaining(movedLabels));
  expect(readLocal(f.options.globalDb,"herdr-placement",id)).toEqual(movedPlace);
 });
 it("generates valid placement for a long non-UUID session ID",async()=>{
  const f=runtimeFixture(),pi=join(f.options.root,"pi");writeFileSync(pi,"#!/bin/sh\n",{mode:0o700});
  vi.stubEnv("SPIDER_ROAM_PI",pi);
  vi.spyOn(hcApi,"observeCoreIdentity").mockResolvedValue({coreId:"selected",sessionNamespace:"selected",socket:"/selected.sock"} as CoreIdentity);
  const longId=("long-session-"+"x".repeat(200)) as SessionId;
  const expected={"herdr.space":"sp9179830ea6391b580dbb3505656cc13d","herdr.tab":"tb9179830ea6391b580dbb3505656cc13d"};
  const runs:string[][]=[];
  vi.spyOn(hcApi,"invokeCli").mockImplementation(async(_binary,argv)=>{
   if(argv[0]==="ls")return {terminals:[]};
   if(argv[0]==="run"){runs.push([...argv]);return {address:"selected:t"};}
   throw new Error("unexpected hc call");
  });
  await createLocalIO(f.options).launch({home:{...f.home,sessionId:longId},placement:{...f.placement,sessionId:longId}});
  expect(runs).toHaveLength(1);
  expect(runs[0]).toEqual(expect.arrayContaining([`herdr.space=${expected["herdr.space"]}`,`herdr.tab=${expected["herdr.tab"]}`]));
  expect(selectPlacementLabels(longId,[{labels:{...expected,"spider.kind":"session","spider.session":longId}}])).toEqual(expected);
  expect(readLocal(f.options.globalDb,"herdr-placement",longId)).toEqual(expected);
 });
 it("uses saved placement when the terminal lookup fails",async()=>{
  const f=runtimeFixture(),pi=join(f.options.root,"pi");writeFileSync(pi,"#!/bin/sh\n",{mode:0o700});
  vi.stubEnv("SPIDER_ROAM_PI",pi);
  vi.spyOn(hcApi,"observeCoreIdentity").mockResolvedValue({coreId:"selected",sessionNamespace:"selected",socket:"/selected.sock"} as CoreIdentity);
  writeLocal(f.options.globalDb,"herdr-placement",id,{"herdr.space":"saved-space","herdr.tab":"saved-tab","herdr.close":"park"});
  const original=launcherApi.createLocalExactHc;
  vi.spyOn(launcherApi,"createLocalExactHc").mockImplementation(input=>({...original(input),placementLabels:async()=>{throw new Error("lookup failed");}}));
  const runs:string[][]=[];
  vi.spyOn(hcApi,"invokeCli").mockImplementation(async(_binary,argv)=>{
   if(argv[0]==="run"){runs.push([...argv]);return {address:"selected:t"};}
   throw new Error("unexpected hc call");
  });
  await createLocalIO(f.options).launch({home:f.home,placement:f.placement});
  expect(runs).toHaveLength(1);
  expect(runs[0].filter((_value,index,all)=>all[index-1]==="--label")).toEqual(["herdr.space=saved-space","herdr.tab=saved-tab","herdr.close=park","spider.kind=session",`spider.session=${id}`,`spider.machine=${box}`,"spider.roam.epoch=3"]);
 });
 it("gives a moved session a place when lookup fails without a saved one",async()=>{
  const f=runtimeFixture(),pi=join(f.options.root,"pi");writeFileSync(pi,"#!/bin/sh\n",{mode:0o700});
  vi.stubEnv("SPIDER_ROAM_PI",pi);
  vi.spyOn(hcApi,"observeCoreIdentity").mockResolvedValue({coreId:"selected",sessionNamespace:"selected",socket:"/selected.sock"} as CoreIdentity);
  const runs:string[][]=[];
  vi.spyOn(hcApi,"invokeCli").mockImplementation(async(_binary,argv)=>{
   if(argv[0]==="ls")throw new Error("core unavailable");
   runs.push([...argv]);return {address:"selected:t"};});
  await createLocalIO(f.options).launch({home:f.home,placement:f.placement});
  expect(runs[0].filter((_value,index,all)=>all[index-1]==="--label")).toEqual([...movedLabels,"spider.kind=session",`spider.session=${id}`,`spider.machine=${box}`,"spider.roam.epoch=3"]);
 });
 it("leaves an unmoved session without a known place unplaced",async()=>{
  const f=runtimeFixture(),pi=join(f.options.root,"pi");writeFileSync(pi,"#!/bin/sh\n",{mode:0o700});
  vi.stubEnv("SPIDER_ROAM_PI",pi);
  vi.spyOn(hcApi,"observeCoreIdentity").mockResolvedValue({coreId:"selected",sessionNamespace:"selected",socket:"/selected.sock"} as CoreIdentity);
  const runs:string[][]=[];
  vi.spyOn(hcApi,"invokeCli").mockImplementation(async(_binary,argv)=>{
   if(argv[0]==="ls")return {terminals:[]};
   if(argv[0]==="run"){runs.push([...argv]);return {address:"selected:t"};}
   throw new Error("unexpected hc call");
  });
  // Stop and Start raise the epoch without a move.
  await createLocalIO(f.options).launch({home:{...f.home,epoch:3,moveId:null},placement:f.placement});
  expect(runs).toHaveLength(1);
  expect(runs[0].filter((_value,index,all)=>all[index-1]==="--label")).toEqual(["spider.kind=session",`spider.session=${id}`,`spider.machine=${box}`,"spider.roam.epoch=3"]);
  expect(readLocal(f.options.globalDb,"herdr-placement",id)).toBeUndefined();
 });
 it("detached exact-file launch uses the destination environment",async()=>{
  const f=runtimeFixture(),pi=join(f.options.root,"pi");writeFileSync(pi,"#!/bin/sh\n",{mode:0o700});
  vi.stubEnv("SPIDER_ROAM_PI",pi);vi.stubEnv("HC_TERMINAL_ID","inherited");vi.stubEnv("HC_SESSION","foreign");vi.stubEnv("HC_SOCKET","/foreign.sock");vi.stubEnv("SPIDER_HERDR_LEASE_TOKEN","fake-lease");vi.stubEnv("SPIDER_HERDR_HANDOFF_FILE","/foreign-handoff");vi.stubEnv("SPIDER_GLOBAL_ROOT","/foreign-root");vi.stubEnv("AUTH_TOKEN","synthetic-secret");
  vi.stubEnv("SSH_AUTH_SOCK",undefined);
  vi.spyOn(hcApi,"observeCoreIdentity").mockResolvedValue({coreId:"selected",sessionNamespace:"selected",socket:"/selected.sock"} as CoreIdentity);
  const calls:{argv:readonly string[];env:Readonly<NodeJS.ProcessEnv>}[]=[];
  vi.spyOn(hcApi,"invokeCli").mockImplementation(async(_binary,argv,env)=>{if(argv[0]==="ls")return {terminals:[]};calls.push({argv,env});return {address:"selected:t"};});
  const io=createLocalIO(f.options);expect(await io.launch({home:f.home,placement:f.placement})).toEqual({terminal:"selected:t"});
  expect(calls[0].argv).toEqual(["run","--json","--bg","--no-notify","--outlive-parent","--no-parent","--cwd","/mapped/sub","--label",movedLabels[0],"--label",movedLabels[1],"--label","spider.kind=session","--label",`spider.session=${id}`,"--label",`spider.machine=${box}`,"--label","spider.roam.epoch=3","--","/usr/bin/env",`PATH=${calls[0].env.PATH}`,`PI_CODING_AGENT_DIR=${calls[0].env.PI_CODING_AGENT_DIR}`,`SPIDER_GLOBAL_ROOT=${f.options.root}`,"PI_SUBAGENT_CHILD=0",`SPIDER_ROAM_V0_LAUNCH={"sessionId":"${id}","machineId":"${box}","homeEpoch":3}`,pi,"--session","/sessions/exact.jsonl"]);
  expect(calls[0].env).toMatchObject({HC_SESSION:"selected",HC_SOCKET:"/selected.sock",SPIDER_GLOBAL_ROOT:f.options.root});
  expect(calls[0].env.HC_TERMINAL_ID).toBeUndefined();expect(calls[0].env.SPIDER_HERDR_LEASE_TOKEN).toBeUndefined();expect(calls[0].env.SPIDER_HERDR_HANDOFF_FILE).toBeUndefined();
  expect(calls[0].env.PI_CODING_AGENT_DIR).toBeTruthy();expect(calls[0].env.PATH!.split(delimiter)).toContain(dirname(process.execPath));expect(calls[0].argv.join(" ")).not.toContain("synthetic-secret");
 });
 it("passes tool PATH, agent settings, and a local ssh socket to pi without client environment forwarding", async () => {
  const f = runtimeFixture(), pi = join(f.options.root,"pi"), agent = join(f.options.root,"agent"), sock = join(f.options.root,"ssh.sock");
  writeFileSync(pi,"#!/bin/sh\nprintf '%s\\n' \"$PATH\" \"$PI_CODING_AGENT_DIR\" \"$SPIDER_GLOBAL_ROOT\" \"$PI_SUBAGENT_CHILD\" \"$SSH_AUTH_SOCK\" \"$FAKE_PROVIDER_KEY\" \"$@\"\n",{mode:0o700});
  vi.stubEnv("SPIDER_ROAM_PI",pi); vi.stubEnv("PI_CODING_AGENT_DIR",agent); vi.stubEnv("SSH_AUTH_SOCK",sock);
  vi.stubEnv("PATH","/fixture/login/bin:/usr/bin:/bin"); vi.stubEnv("FAKE_PROVIDER_KEY","must-not-be-forwarded");
  vi.spyOn(hcApi,"observeCoreIdentity").mockResolvedValue({coreId:"selected",sessionNamespace:"selected",socket:"/selected.sock"} as CoreIdentity);
  let program: readonly string[] = [];
  vi.spyOn(hcApi,"invokeCli").mockImplementation(async (_binary,argv) => {if(argv[0]==="ls")return {terminals:[]}; program = argv.slice(argv.indexOf("--")+1); return {address:"selected:t"};});
  await createLocalIO(f.options).launch({home:f.home,placement:f.placement});
  const [toolPath,agentDir,root,child,ssh,secret,...args] = execFileSync(program[0],[...program.slice(1)],{encoding:"utf8",env:{PATH:"/usr/bin:/bin"}}).trimEnd().split("\n");
  expect(toolPath.split(delimiter)).toContain("/fixture/login/bin");
  expect([agentDir,root,child,ssh,secret]).toEqual([agent,f.options.root,"0",sock,""]);
  expect(args).toEqual(["--session",f.placement.file]);
  expect(program.join(" ")).not.toContain("must-not-be-forwarded");
 });
 it("supervisor entries include missing homes",async()=>{
  const f=runtimeFixture(),local=createLocalRuntime(f.options,f.io);
  expect(await local.activate(f.home,f.placement)).toEqual({ok:true,value:undefined});
  f.setHome(null);
  expect(await local.entries()).toEqual([{sessionId:id,home:null,placement:f.placement}]);
 });
 it("a stale supervisor tick does not stop the pi that already has a local running home", async () => {
  const f = runtimeFixture(), local = createLocalRuntime(f.options,f.io);
  writeLocal(f.options.globalDb,"relocate-managed",id,f.placement);
  f.options.homes.list = async () => [{...f.home,machineId:hub,epoch:2,state:"moving",destination:box,moveId:f.home.moveId!}];
  f.setLock({identity:{pid:42,startIdentity:"pi-42"},bootId:"boot",pendingOperationId:null,pendingFile:null,pendingCoreId:null,operationId:null});
  f.setProbe({kind:"live",startIdentity:"pi-42",pi:true});
  f.setTerminals([{terminal:"core:t",state:"live",pid:42,owned:true}]);
  const signal = f.io.signal;
  f.io.signal = async (pid, kind) => { await signal(pid, kind); f.setLock(null); f.setProbe({kind:"absent"}); f.setTerminals([]); };
  const loop = createHomeSupervisor({...local,stopStopped:local.enforceStopped,machineId:box,clock:f.options.clock,report() {}}, () => {});
  await loop.tick();
  expect(f.signalled).toEqual([]);
  expect(await local.owner(id)).toEqual({kind:"live",pid:42,terminal:"core:t"});
 });
 it.each(["moved to the Mac", "missing", "unreadable"] as const)("checks the returning box pi with a malformed placement when its home is %s", async state => {
  const f = runtimeFixture(), local = createLocalRuntime(f.options,f.io);
  writeLocal(f.options.globalDb,"relocate-managed",id,{sessionId:id,file:"/old/s.jsonl"});
  f.setLock({identity:{pid:42,startIdentity:"pi-42"},bootId:"boot",pendingOperationId:null,pendingFile:null,pendingCoreId:null,operationId:null});
  f.setProbe({kind:"live",startIdentity:"pi-42",pi:true});
  f.setTerminals([{terminal:"core:t",state:"live",pid:42,owned:true}]);
  const signal = f.io.signal;
  f.io.signal = async (pid, kind) => { await signal(pid, kind); f.setLock(null); f.setProbe({kind:"absent"}); f.setTerminals([]); };
  const loop = createHomeSupervisor({...local,stopStopped:local.enforceStopped,machineId:box,clock:f.options.clock,report() {}}, () => {});
  await loop.tick();
  expect(f.signalled).toEqual([]);
  f.setHome(state === "missing" ? null : {...f.home,machineId:hub,epoch:4});
  if (state === "unreadable") f.options.homes.read = async () => { throw new Error("database unreadable"); };
  await loop.tick();
  expect(f.signalled).toEqual(state === "moved to the Mac" ? [42] : []);
  expect(f.launches).toEqual([]);
 });
 it("stops the returning box pi with a malformed placement when its home is stopped", async () => {
  const f = runtimeFixture(), local = createLocalRuntime(f.options,f.io);
  writeLocal(f.options.globalDb,"relocate-managed",id,{sessionId:id,file:"/old/s.jsonl"});
  claimFixtureLock(f);
  f.io.bootId = async () => "boot";
  f.setTerminals([{terminal:"core:t",state:"live",pid:42,owned:true}]);
  const signal = f.io.signal;
  f.io.signal = async (pid, kind) => { await signal(pid, kind); f.setLock(null); f.setProbe({kind:"absent"}); f.setTerminals([]); };
  const loop = createHomeSupervisor({...local,stopStopped:local.enforceStopped,machineId:box,clock:f.options.clock,report() {}}, () => {});
  await loop.tick();
  expect(f.signalled).toEqual([]);
  const stopped = {...f.home,state:"stopped" as const,epoch:4,moveId:null,updatedAt:2};
  f.options.globalDb.prepare("INSERT INTO session_homes(session_id,machine_id,epoch,state,destination,move_id,updated_at) VALUES (?,?,?,?,?,?,?)")
   .run(id,box,stopped.epoch,stopped.state,stopped.destination,stopped.moveId,stopped.updatedAt);
  f.setHome(stopped);
  await loop.tick();
  expect(f.signalled).toEqual([42]);
  expect(f.launches).toEqual([]);
  expect(await local.observeStopped(stopped)).toMatchObject({evidence:{kind:"pending",blockers:expect.arrayContaining([
   {kind:"record",record:"relocate-managed",sessionId:id},
  ])}});
 });
 it.each(["before", "during"] as const)("a generic supervisor tick does not signal if a stopped row arrives %s process inspection", async when => {
  const f = runtimeFixture(), local = createLocalRuntime(f.options,f.io);
  const older = {...f.home,machineId:hub}, stopped = {...f.home,state:"stopped" as const,epoch:4};
  writeLocal(f.options.globalDb,"relocate-managed",id,f.placement);
  f.options.homes.list = async () => [older];
  f.setHome(when === "before" ? stopped : older);
  const tree = f.io.tree;
  f.io.tree = async pid => { f.setHome(stopped); return tree(pid); };
  claimFixtureLock(f);
  f.setTerminals([{terminal:"core:t",state:"live",pid:42,owned:true}]);
  const signal = f.io.signal;
  f.io.signal = async (pid, kind) => { await signal(pid, kind); f.setLock(null); f.setProbe({kind:"absent"}); f.setTerminals([]); };
  const report = vi.fn();
  const loop = createHomeSupervisor({...local,stopStopped:local.enforceStopped,machineId:box,clock:f.options.clock,report}, () => {});
  await loop.tick();
  expect(f.signalled).toEqual([]);
  expect(f.launches).toEqual([]);
  expect(report).toHaveBeenCalledWith(id,expect.objectContaining({code:"home-conflict"}));
 });
 it("reports one malformed placement and still restarts the healthy session", async () => {
  const f = runtimeFixture(), local = createLocalRuntime(f.options,f.io);
  let now = 0;
  vi.spyOn(f.options.clock,"now").mockImplementation(() => now);
  writeLocal(f.options.globalDb,"relocate-managed",id,f.placement);
  const report = vi.fn(), stop = vi.fn(local.stop);
  const loop = createHomeSupervisor({...local,stopStopped:local.enforceStopped,stop,machineId:box,clock:f.options.clock,report}, () => {});
  await loop.tick();
  expect(f.launches).toHaveLength(1);
  const broken = "old-placement" as SessionId;
  writeLocal(f.options.globalDb,"relocate-managed",broken,{sessionId:broken,file:"/old/s.jsonl"});
  f.options.homes.list = async () => [f.home,{...f.home,sessionId:broken}];
  // Report the bad placement without waiting for the healthy launch to settle.
  await loop.tick();
  expect(f.launches.map(request => request.home.sessionId)).toEqual([id]);
  expect(report).toHaveBeenCalledExactlyOnceWith(broken,expect.objectContaining({code:"destination-copy-missing",nextStep:expect.stringContaining("Restore")}));
  // If the launch never takes its lock, it is retried after the settle timeout.
  now = 45_000;
  await loop.tick();
  expect(f.launches.map(request => request.home.sessionId)).toEqual([id,id]);
  expect(stop).not.toHaveBeenCalled();
  expect(report).toHaveBeenCalledTimes(1);
 });
 it("an unattributable placement does not mark another session's placement invalid", async () => {
  const f = runtimeFixture();
  f.options.globalDb.prepare("INSERT INTO roam_cursors (peer_machine,peer_stream,last_seq) VALUES ('',?,0)")
   .run('spider-local:relocate-managed:[null,');
  expect(await createLocalRuntime(f.options,f.io).entries()).toEqual([{sessionId:id,home:f.home,placement:null}]);
 });
 it("activation waits for an in-flight supervisor stop before updating membership",async()=>{
  const f=runtimeFixture(),worktree=createReplica("worktree",box);fixtures.push(worktree);
  const placement={...f.placement,repoKey:"fixture-repo",workspaceId:"fixture-workspace",stores:["global",worktree.storeKey]} as SessionPlacement;
  f.options.globalDb.prepare("INSERT INTO roam_repo_maps(repo_key,path,worktree_command_json) VALUES ('fixture-repo',?,NULL)").run(worktree.root);
  f.options.globalDb.prepare("INSERT INTO roam_workspace_maps(repo_key,workspace_id,path) VALUES ('fixture-repo','fixture-workspace',?)").run(worktree.root);
  writeLocal(f.options.globalDb,"mapping-redirect",worktree.storeKey,worktree.db.raw.name);
  worktree.db.prepare("INSERT INTO sessions(id,started_at) VALUES (?,1)").run(id);
  worktree.db.prepare("INSERT INTO roam_sessions(session_id,epoch,state) VALUES (?,1,'frozen')").run(id);
  const moving={...f.home,machineId:hub,epoch:2,state:"moving",destination:box} as unknown as RunningHome;
  f.setHome(moving);
  recordLocation(f.options.globalDb,{sessionId:id,stores:placement.stores,home:moving,file:placement.file,cwd:placement.cwd});
  let entered!:()=>void,release!:()=>void;
  const stopping=new Promise<void>(done=>entered=done),gate=new Promise<void>(done=>release=done);
  f.io.writerBlockers=async()=>{entered();await gate;return [];};
  const installer=createLocalRuntime(f.options,f.io),supervisor=createLocalRuntime(f.options,f.io);
  const stop=supervisor.stop(id); await stopping;
  // The committed running home can reach the replica while the old Stop
  // already holds its state lock. Activation must follow that Stop's work.
  f.setHome(f.home);
  const activate=installer.activate(f.home,placement);
  try { expect(worktree.db.prepare("SELECT epoch,state FROM roam_sessions WHERE session_id=?").get(id)).toEqual({epoch:1,state:"frozen"}); }
  finally { release(); await Promise.all([stop,activate]); }
  expect(await stop).toEqual({ok:true,value:undefined});expect(await activate).toEqual({ok:true,value:undefined});
  expect(worktree.db.prepare("SELECT epoch,state FROM roam_sessions WHERE session_id=?").get(id)).toEqual({epoch:3,state:"active"});
  expect(f.launches).toHaveLength(0);
 });
 it.each(["source release", "source deadline", "supervisor release", "supervisor deadline"] as const)("keeps Stop queued behind an in-flight launch until %s", async event => {
  const f = runtimeFixture(), starter = createLocalRuntime(f.options,f.io), stopper = createLocalRuntime(f.options,f.io);
  const moving = {...f.home,epoch:4,state:"moving" as const,destination:hub,moveId:f.home.moveId!};
  const inLaunch = deferred(), finish = deferred();
  f.io.launch = async () => { inLaunch.resolve(); await finish.promise; return {terminal:"core:t"}; };
  const started = starter.start(f.home,f.placement);
  let stopped: ReturnType<typeof stopper.stop> | undefined;
  try {
   expect(await Promise.race([inLaunch.promise, started])).toBeUndefined();
   const generic = event.startsWith("supervisor");
   f.options.homes.read = async () => generic ? {...f.home,machineId:hub} : moving;
   const readyMs = DEFAULT_LIMITS.readyMs;
   f.options.limits = { ...f.options.limits, readyMs };
   f.options.clock = { ...readyClock, now: () => Date.now() };
   vi.useFakeTimers({toFake:["Date","setTimeout","clearTimeout"]});
   let settled = false;
   stopped = stopper.stop(id,generic ? null : moving).finally(() => { settled = true; });
   // Drive past the process lock's default budget while the launch still owns it.
   await vi.advanceTimersByTimeAsync(5_000);
   expect(settled).toBe(false);
   if (event.endsWith("release")) {
    finish.resolve();
    expect(await stopped).toEqual({ok:true,value:undefined});
   } else {
    await vi.advanceTimersByTimeAsync(readyMs - 5_000);
    expect(await stopped).toMatchObject({ok:false,refusal:{code:"stop-timeout",message:expect.stringContaining("Last step: session-lock."),nextStep:expect.stringMatching(/Retry Stop/)}});
   }
  } finally {
   finish.resolve(); await Promise.all([started, stopped]); vi.useRealTimers();
  }
 });
 it("does not spawn after a pause is published while start awaits its state lock", async () => {
  const f = runtimeFixture();
  mkdirSync(join(f.options.root, "roam"), { recursive: true, mode: 0o700 });
  writeFileSync(join(f.options.root, "roam", "config.json"), "{}", { mode: 0o600 });
  vi.spyOn(processIdentity, "processStartTime").mockReturnValue("fixture-start");
  vi.spyOn(process, "kill").mockImplementation(() => true);
  const entered = deferred(), release = deferred(), waiting = deferred();
  const realLock = registry.withProcessLock;
  const held = realLock(join(f.options.root, "herdr"), `v0-state:${id}`, async () => { entered.resolve(); await release.promise; });
  onTestFinished(async () => { release.resolve(); await held; });
  await entered.promise;
  const lock = vi.spyOn(registry, "withProcessLock").mockImplementation(((root, key, work, options) => {
   if (key === `v0-state:${id}`) waiting.resolve();
   return realLock(root, key, work, options);
  }) as typeof registry.withProcessLock);
  const pending = createLocalRuntime(f.options, f.io).start(f.home, f.placement);
  await waiting.promise;
  const run = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
  await beginPause(f.options.root, run);
  await endPause(f.options.root, run);
  release.resolve();
  try { expect(await pending).toMatchObject({ ok: false }); expect(f.launches).toHaveLength(0); }
  finally { lock.mockRestore(); }
 });
 it("a destination cannot activate from a moving predecessor",async()=>{
  const f=runtimeFixture(),local=createLocalRuntime(f.options,f.io);
  f.setHome({...f.home,machineId:hub,epoch:2,state:"moving",destination:box} as unknown as RunningHome);
  expect(await local.activate(f.home,f.placement)).toMatchObject({ok:false,refusal:{code:"home-conflict"}});
  expect(f.launches).toHaveLength(0);
  expect((await local.start(f.home,f.placement)).ok).toBe(false);
  expect((await local.activate({...f.home,epoch:4},f.placement)).ok).toBe(false);
 });
 it("launch only for the current local running home",async()=>{
  const f=runtimeFixture(), local=createLocalRuntime(f.options,f.io);
  for(const home of [null,{...f.home,machineId:hub},{...f.home,epoch:4},{...f.home,state:"stopped" as const},{...f.home,state:"moving" as const,destination:hub}]) {
   f.setHome(home as RunningHome|null);
   expect((await local.start(f.home,f.placement)).ok).toBe(false);
  }
  expect(f.launches).toHaveLength(0);
  f.setHome(f.home); f.setLock({identity:{pid:42,startIdentity:"pi-42"},bootId:"boot",pendingOperationId:null,pendingFile:null,pendingCoreId:null,operationId:null}); f.setProbe({kind:"unknown"});
  expect((await local.start(f.home,f.placement)).ok).toBe(false);expect(f.launches).toHaveLength(0);
 });
 it("lost launch reply does not spawn a second pi",async()=>{
  const f=runtimeFixture(),local=createLocalRuntime(f.options,f.io);
  f.io.launch=async request=>{f.launches.push(request);f.setTerminals([{terminal:"core:t",state:"live",pid:null,kind:"session",launch:{sessionId:id,machineId:box,epoch:3,cwd:f.placement.cwd,file:f.placement.file}}]);throw new Error("lost reply");};
  expect(await local.start(f.home,f.placement)).toMatchObject({ok:false,refusal:{code:"start-pending"}});
  expect(await local.start(f.home,f.placement)).toMatchObject({ok:false,refusal:{code:"start-pending"}});
  expect(await local.owner(id)).toEqual({kind:"unknown"});expect(f.launches).toHaveLength(1);
  f.setLock({identity:{pid:42,startIdentity:"pi-42"},bootId:"boot",pendingOperationId:null,pendingFile:null,pendingCoreId:null,operationId:null});f.setProbe({kind:"live",startIdentity:"pi-42",pi:true});f.setTerminals([{terminal:"core:t",state:"live",pid:42}]);
  expect(await local.start(f.home,f.placement)).toEqual({ok:true,value:{terminal:"core:t"}});
  expect(await local.confirm(f.home,f.placement)).toEqual({ok:true,value:{terminal:"core:t"}});
  expect(f.launches).toHaveLength(1);
 });
 it("confirms a supervisor-first launch without starting a second pi", async () => {
  const f = runtimeFixture(), race = supervisorRace(f), start = race.p.start;
  race.p.start = async (...args) => { const result=await start(...args); claimFixtureLock(f); return result; };
  const outcome = await relocate(request,race.p);
  expect(race.hubStart()).toMatchObject({ok:false,refusal:{code:"start-pending"}});
  expect(f.launches).toHaveLength(1);
  expect(outcome).toMatchObject({ok:true,value:{terminal:"core:t",disposition:"relocated"}});
 });
 it("waits for the supervisor's pi to claim its ID lock", async () => {
  vi.useFakeTimers();
  try {
   const f = runtimeFixture(), race = supervisorRace(f);
   const pending = relocate(request,race.p,{clock:readyClock,timeoutMs:1_000});
   let result: Awaited<typeof pending> | undefined;
   void pending.then(value=>{result=value;});
   await race.started;
   await vi.advanceTimersByTimeAsync(249);
   expect(result).toBeUndefined();
   claimFixtureLock(f);
   await vi.advanceTimersByTimeAsync(1);
   expect(await pending).toMatchObject({ok:true,value:{terminal:"core:t",disposition:"relocated"}});
   expect(f.launches).toHaveLength(1);
  } finally { vi.useRealTimers(); }
 });
 it("returns the original pending refusal at the bound when no owner appears", async () => {
  vi.useFakeTimers();
  try {
   const f = runtimeFixture(), race = supervisorRace(f);
   const pending = relocate(request,race.p,{clock:readyClock,timeoutMs:1_000});
   let result: Awaited<typeof pending> | undefined;
   void pending.then(value=>{result=value;});
   await race.started;
   await vi.advanceTimersByTimeAsync(999);
   expect(result).toBeUndefined();
   await vi.advanceTimersByTimeAsync(1);
   const start = race.hubStart();
   if (!start || start.ok) throw new Error("the hub start did not refuse");
   expect(await pending).toMatchObject({ok:false,step:"start-destination",refusal:start.refusal});
   expect(f.launches).toHaveLength(1);
  } finally { vi.useRealTimers(); }
 });
 it.each(["session", "checkout", "epoch"] as const)("keeps the pending refusal for an owner from a different %s", async mismatch => {
  vi.useFakeTimers();
  try {
   const f = runtimeFixture(), race = supervisorRace(f,mismatch);
   const pending = relocate(request,race.p,{clock:readyClock,timeoutMs:1_000});
   let result: Awaited<typeof pending> | undefined;
   void pending.then(value=>{result=value;});
   await race.started;
   claimFixtureLock(f);
   await vi.advanceTimersByTimeAsync(999);
   expect(result).toBeUndefined();
   await vi.advanceTimersByTimeAsync(1);
   const start=race.hubStart();
   if (!start || start.ok) throw new Error("the hub start did not refuse");
   expect(await pending).toMatchObject({ok:false,step:"start-destination",refusal:start.refusal});
   expect(f.launches).toHaveLength(1);
  } finally { vi.useRealTimers(); }
 });
 it.each(["session", "checkout", "epoch", "session file", "machine"] as const)("does not confirm a terminal from a different %s", async mismatch => {
  const f = runtimeFixture();
  f.setLock({identity:{pid:42,startIdentity:"pi-42"},bootId:"boot",pendingOperationId:null,pendingFile:null,pendingCoreId:null,operationId:null});
  f.setProbe({kind:"live",startIdentity:"pi-42",pi:true});
  const labels = {"spider.kind":"session","spider.session":mismatch === "session" ? "another-session" : id,
   "spider.machine":mismatch === "machine" ? hub : box,"spider.roam.epoch":mismatch === "epoch" ? "2" : "3"};
  vi.spyOn(hcApi,"invokeCli").mockImplementation(async (_binary,argv) => argv[0] === "ls"
   ? {terminals:[{address:"core:t",state:"live",pid:42}]}
   : {address:"core:t",state:"live",pid:42,labels,cwd:mismatch === "checkout" ? "/other/sub" : f.placement.cwd,
      argv:["pi","--session",mismatch === "session file" ? "/other/session.jsonl" : f.placement.file]});
  const local = createLocalRuntime(f.options,{...f.io,terminals:createLocalIO(f.options).terminals});
  expect(await local.confirm(f.home,f.placement,true)).toMatchObject({ok:false,refusal:{code:"start-pending"}});
 });
 it("does not confirm an owner whose terminal launch details are unavailable", async () => {
  const f = runtimeFixture();
  claimFixtureLock(f);
  vi.spyOn(hcApi,"invokeCli").mockImplementation(async (_binary,argv) => argv[0] === "ls"
   ? {terminals:[{address:"core:t",state:"live",pid:42}]}
   : {address:"core:t",state:"live",pid:42,labels:{"spider.kind":"session","spider.session":id,"spider.machine":box,"spider.roam.epoch":"3"}});
  const local = createLocalRuntime(f.options,{...f.io,terminals:createLocalIO(f.options).terminals});
  expect(await local.confirm(f.home,f.placement,true)).toMatchObject({ok:false,refusal:{code:"start-pending"}});
 });
 it.each([true,false])("private exact confirmation acknowledges only a matching launch (match=%s)", async matches => {
  const f = runtimeFixture();
  const child = spawn(process.execPath,["-e",`process.title="pi";process.once("message",()=>process.exit(0));process.send("ready");`],{stdio:["ignore","ignore","ignore","ipc"]});
  const exited = once(child,"exit");
  let held: IdLockHandle | undefined;
  try {
   const [ready] = await Promise.race([once(child,"message"),exited]);
   expect(ready).toBe("ready");
   const pid = child.pid!, startIdentity = handoff.processStartIdentity(pid);
   if (!startIdentity) throw new Error("fixture process identity unavailable");
   held = await claimIdLock(join(f.options.root,"herdr"),id,{pid,startIdentity},async()=>({kind:"unknown"}));
   vi.spyOn(hcApi,"invokeCli").mockImplementation(async (_binary,argv) => argv[0] === "ls"
    ? {terminals:[{address:"core:t",state:"live",pid}]}
    : {address:"core:t",state:"live",pid,cwd:f.placement.cwd,argv:["pi","--session",f.placement.file],
       labels:{"spider.kind":"session","spider.session":id,"spider.machine":box,"spider.roam.epoch":matches ? "3" : "2"}});
   const result = await handleRelocateAgent({version:1,kind:"confirm",home:f.home,placement:f.placement,exact:true},f.options);
   expect(result).toMatchObject(matches ? {ok:true,value:{version:1,terminal:"core:t",exact:true}} : {ok:false,refusal:{code:"start-pending"}});
  } finally {
   await held?.release();
   if (child.connected) child.send("exit");
   await exited;
  }
 });
 it("confirm requires a live pi with the matching ID lock",async()=>{
  const f=runtimeFixture(),local=createLocalRuntime(f.options,f.io);
  f.setTerminals([{terminal:"core:t",state:"live",pid:42}]);
  expect((await local.confirm(f.home,f.placement)).ok).toBe(false);
  f.setLock({identity:{pid:42,startIdentity:"pi-42"},bootId:"boot",pendingOperationId:null,pendingFile:null,pendingCoreId:null,operationId:null});f.setProbe({kind:"live",startIdentity:"other",pi:true});
  expect((await local.confirm(f.home,f.placement)).ok).toBe(false);
 });
});

it("live hub resolves the first peer without restarting its listener", async () => {
  const local = createReplica("global", hub); fixtures.push(local);
  const scratch = join(process.cwd(), ".spider/scratch");
  mkdirSync(scratch, { recursive: true });
  const root = mkdtempSync(join(scratch, "r")), roam = join(root, "roam"), configFile = join(roam, "config.json");
  fixtures.push({ close: () => rmSync(root, { recursive: true, force: true }) });
  mkdirSync(roam, { mode: 0o700 });
  const config: RoamConfig = { enabled: true, role: "hub", machineId: hub, hubMachineId: hub, peers: [], coreUnit: "launchd",
    discoveryRoots: [], syncMs: 120_000, limits: DEFAULT_LIMITS, intercom: disabledIntercom() };
  const writeConfig = (value: unknown) => {
    writeFileSync(`${configFile}.new`, JSON.stringify(value), { mode: 0o600 }); renameSync(`${configFile}.new`, configFile);
  };
  writeFileSync(join(roam, "machine.json"), JSON.stringify({ machineId: hub }), { mode: 0o600 });
  writeConfig(config);
  const peer: Peer = { machineId: box, alias: "build-box", node: "/home/demo/bin/node", pi: "/home/demo/bin/pi",
    cli: "/home/demo/cli.mjs", core: "/home/demo/bin/hc", globalRoot: "/home/demo/spider", agentDir: "/home/demo/agent" };
  vi.stubEnv("HC_SOCKET", join(root, "hc.sock")); vi.stubEnv("HC_SESSION", "live-roster");
  vi.spyOn(liveness, "requireCoreAvailable").mockResolvedValue(undefined);
  let removeBeforeSend = false;
  vi.spyOn(hcApi, "invokeCli").mockImplementation(async (_binary, argv) => {
    if (argv[0] === "server") return { core: { id: "local-core" }, version: "0.1.16" };
    if (removeBeforeSend) writeConfig(config);
    return { machines: [{ name: "build-box", id: "box-core", state: "connected" }] };
  });
  const calls: string[] = [];
  vi.spyOn(bytesClient, "invokeBytes").mockImplementation(async (_binary, argv, _env, options) => {
    expect(argv.slice(0, 3)).toEqual(["exec", "--on", "build-box"]);
    if (argv.includes("cat")) {
      calls.push("identity");
      return Buffer.from(JSON.stringify({ machineId: box }));
    }
    expect(argv.slice(-3)).toEqual(["roam", "agent", "--v0"]);
    const request = JSON.parse(options.stdin!.toString("utf8"));
    calls.push(request.operation.kind);
    return Buffer.from(JSON.stringify({ ok: true, value: { version: 1, outcome: { code: 1, reason: "box-not-ready",
      operationId: request.operation.id, home: null, epoch: null, repairCommand: null, value: null } } }));
  });
  const ticks = new Map<() => void, number>();
  const running = await startV0Hub(root, { openCore: () => ({ root, config, db: local.db, close() {} }), readConfig: readLocalIdentity,
    clock: { now: Date.now, later(ms, fn) { ticks.set(fn, ms); return () => { ticks.delete(fn); }; } } });
  const tickConfig = () => {
    const tick = [...ticks].find(([, ms]) => ms === 1000)?.[0];
    expect(tick).toBeDefined(); ticks.delete(tick!); tick!();
  };
  const listener = join(roam, "relocate.sock"), inode = lstatSync(listener).ino, client = requestV0Services(root);
  try {
    await expect(client.sync({ machineId: box })).resolves.toMatchObject({ code: 2, reason: "machine-not-enrolled" });
    expect(calls).toEqual([]);
    // The local index runs even without peers. Enrollment must add just one peer sync.
    const alreadyScheduled = new Set(ticks.keys());
    writeConfig({ ...config, peers: [peer] });
    tickConfig(); tickConfig();
    expect([...ticks].filter(([fn, ms]) => !alreadyScheduled.has(fn) && ms === 0)).toHaveLength(1);
    await expect(client.sync({ machineId: box })).resolves.toMatchObject({ reason: "Synchronization needs attention" });
    expect(calls).toEqual(["identity", "stores"]);
    expect(lstatSync(listener).ino).toBe(inode);
    removeBeforeSend = true;
    await expect(client.sync({ machineId: box })).resolves.toMatchObject({ reason: "Synchronization needs attention" });
    expect(calls).toEqual(["identity", "stores"]);
    removeBeforeSend = false;
    await expect(client.sync({ machineId: box })).resolves.toMatchObject({ code: 2, reason: "machine-not-enrolled" });
    const journal = openDb(join(roam, "journal.db"));
    try { revokeMachine(journal, box); } finally { journal.close(); }
    writeConfig({ ...config, peers: [peer] });
    await expect(client.sync({ machineId: box })).resolves.toMatchObject({ code: 1, reason: "machine-revoked" });
    writeConfig({ ...config, peers: [peer], coreUnit: false });
    await expect(client.sync({})).resolves.toMatchObject({ code: 1, reason: "roaming-disabled" });
    expect(calls).toEqual(["identity", "stores"]);
    expect(lstatSync(listener).ino).toBe(inode);
  } finally { await running.stop(); }
});
