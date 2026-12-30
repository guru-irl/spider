import { contextRelocateFixture, mac as origin, destination as receiver, id as movingSession } from "./fixtures/stopped-relocate";
import { afterEach, describe, expect, it, vi } from "vitest";
import { execFileSync } from "node:child_process";
import * as childProcess from "node:child_process";
import * as handoff from "@spider/herdr/jobs/handoff";
import * as hcApi from "@spider/herdr/client/hc";
import { claimIdLock, inspectIdLock, localBootId } from "@spider/herdr/sessions/id-lock";
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { openDbReadOnly } from "@spider/db-core";
import { createReplica } from "@spider/db-core/testutil";
import { recordLocation } from "@spider/db-core/roam/catalog";
import { readLocal } from "@spider/db-core/roam/local-state";
import { DEFAULT_LIMITS, disabledIntercom, type Transport } from "../contracts";
import * as sessionSocket from "../session-socket";
import { openJournal } from "../journal";
import { openIdleWalReader } from "./fixtures/idle-wal";
import { beginLocalMove } from "../relocate/transfer";
import { contextArrivalHome, contextMovingHome } from "../relocate/context-placement";
import type { RelocateAdapterOptions, RelocateId, LegacyRelocatePlan as RelocatePlan, RunningHome } from "../relocate/types";
import { createLocalIO, createLocalRuntime, probeLocalProcess, stopLocalSession, type LocalIO } from "../relocate/local";
import type { SessionId } from "../relocate/types";
const lockRead = vi.hoisted(() => ({after: undefined as undefined | ((path: string) => Promise<void>)}));
vi.mock("@spider/herdr/sessions/registry", async importOriginal => {
 const actual = await importOriginal<typeof import("@spider/herdr/sessions/registry")>();
 return {...actual, async readPrivateJson(...args: Parameters<typeof actual.readPrivateJson>) {
  const value = await actual.readPrivateJson(...args);
  await lockRead.after?.(args[0]);
  return value;
 }};
});
vi.mock("node:child_process", async importOriginal => {
 const original = await importOriginal<typeof import("node:child_process")>();
 return {...original, execFileSync: vi.fn(original.execFileSync)};
});
const id="33333333-3333-4333-8333-333333333333" as SessionId;
function stopFixture() {
 let now=0, exits=false, reclaimed=false, probes=0;
 const owner={identity:{pid:42,startIdentity:"pi-42"},bootId:"boot",pendingOperationId:null,pendingFile:null,pendingCoreId:null,operationId:null};
 const signals:number[]=[];
 const events:string[]=[];
 const io:LocalIO={inspect:async()=>reclaimed?null:owner,bootId:async()=>owner.bootId,probe:async()=>{probes++;return exits?{kind:"absent"}:{kind:"live",startIdentity:"pi-42",pi:true};},removeStaleLock:async()=>{reclaimed=true;events.push("lock-free");},signal:async pid=>{signals.push(pid);events.push("signal");},shutdown:async()=>{events.push("shutdown");return { delivered: false };},pause:async()=>{events.push("wait");now+=10;if(now>=20)exits=true;},terminals:async()=>exits?[]:[{terminal:"t",state:"live",pid:42,owned:true}],tree:async()=>({descendants:[],groups:[]}),groupBlockers:async()=>[],writerBlockers:async()=>[],launch:async()=>({terminal:"t"})};
 return {io,signals,events,clock:{now:()=>now,later:()=>()=>{}},owner,get probes(){return probes;}};
}
const fixtures: {close():void}[]=[];
afterEach(()=>{lockRead.after=undefined;vi.restoreAllMocks();for(const f of fixtures.splice(0).reverse())f.close();});
const hub="11111111-1111-4111-8111-111111111111",box="22222222-2222-4222-8222-222222222222";
function openFixtureJournal(file: string) {
 const journal = openJournal(file);
 fixtures.push(openIdleWalReader(file));
 return journal;
}
function transferFixture(linked=false, withProjectConfig=false) {
 const global=createReplica("global",hub),target=createReplica("global",box);fixtures.push(global,target);
 const base=join(global.root,"source"),repository=join(target.root,"repo");mkdirSync(base);mkdirSync(repository);
 const env={...process.env,GIT_CONFIG_NOSYSTEM:"1",GIT_CONFIG_GLOBAL:"/dev/null",GIT_AUTHOR_NAME:"Fixture",GIT_AUTHOR_EMAIL:"fixture@example.invalid",GIT_COMMITTER_NAME:"Fixture",GIT_COMMITTER_EMAIL:"fixture@example.invalid"};
 const run:RelocateAdapterOptions["git"]["run"]=async(cwd,argv,opts)=>execFileSync(argv[0],[...argv.slice(1)],{cwd,env:{...env,...opts?.env},input:opts?.stdin});
 const git=(cwd:string,...args:string[])=>execFileSync("git",args,{cwd,env}).toString().trim();
 git(base,"init","-b","main");writeFileSync(join(base,"file.txt"),"base\n");
 if (withProjectConfig) {
  mkdirSync(join(base, ".pi"));
  writeFileSync(join(base, ".pi/settings.json"), "{}\n");
  writeFileSync(join(base, ".pi/APPEND_SYSTEM.md"), "Fixture notes.\n");
 }
 git(base,"add",".");git(base,"commit","-m","base");git(repository,"clone",base,".");
 let sourceRoot=base;
 if(linked){sourceRoot=join(global.root,"linked");git(base,"worktree","add","-b","feature",sourceRoot);}
 mkdirSync(join(sourceRoot,"sub"));writeFileSync(join(sourceRoot,"file.txt"),"staged\n");git(sourceRoot,"add","file.txt");writeFileSync(join(sourceRoot,"file.txt"),"unstaged\n");writeFileSync(join(sourceRoot,"untracked.txt"),"untracked\n");
 const file=join(global.root,"session.jsonl");writeFileSync(file,JSON.stringify({type:"session",version:3,id,cwd:join(sourceRoot,"sub"),timestamp:"2020-01-01T00:00:00Z"})+"\n"+JSON.stringify({type:"message",id:"entry-1",parentId:null,timestamp:"2020-01-01T00:00:00Z",message:{role:"user",content:[{type:"text",text:"synthetic"}]}})+"\n");
 const journal=openFixtureJournal(join(global.root,"journal.db")),targetJournal=openFixtureJournal(join(target.root,"journal.db"));
 const limits={...DEFAULT_LIMITS,chunkBytes:512,retryDelaysMs:[0]};
 const sourceHome={sessionId:id,machineId:hub,epoch:1,state:"running" as const,destination:null,moveId:null,updatedAt:1};
 const sourcePlacement={sessionId:id,machineId:hub,repoKey:"fixture-repo",workspaceId:"fixture-workspace",repository:base,cwd:join(sourceRoot,"sub"),file,stores:["global" as const],historyMachine:hub};
 const checkout=join(target.root,"checkout");
 const plan:RelocatePlan={moveId:"v0-transfer" as RelocateId,source:sourceHome,sourcePlacement,destinationPlacement:{...sourcePlacement,machineId:box,repository,cwd:join(checkout,"sub"),file:join(target.root,"installed.jsonl"),stores:["global","worktree:fixture-repo:fixture-workspace"]},destinationPrerequisites:[git(base,"rev-parse","HEAD")],startedAt:1};
 const moving={...sourceHome,state:"moving" as const,epoch:2,moveId:plan.moveId,destination:box};
 const home:RunningHome={...sourceHome,machineId:box,epoch:3,moveId:plan.moveId};
 const transport:Transport={resolve:async p=>p,bootstrapProbe:async()=>{throw new Error("unused");},exec:async()=>{throw new Error("unused");},run:async()=>({terminal:"t"}),read:async()=>Buffer.alloc(0),write:async()=>{}};
 const make=(replica:typeof global,machine:string,j:typeof journal):RelocateAdapterOptions=>({root:replica.root,globalDb:replica.db,config:{enabled:false,role:machine===hub?"hub":"box",machineId:machine,hubMachineId:hub,peers:[],discoveryRoots:[],coreUnit:"core",syncMs:10000,limits,intercom:disabledIntercom()},homes:{read:async()=>moving,list:async()=>[moving],initialize:async()=>sourceHome,compareAndSwap:async()=>({kind:"conflict",home:moving})},journal:j,sync:{start(){},stop(){},sync:async()=>[],barriers:async()=>true},transport,clock:{now:()=>1,later:()=>()=>{}},git:{run,journal:j,limits,scratch:join(replica.root,"roam","staging"),worktreeCommand:null},workspaceImport:{run,journal:j,limits,scratch:join(replica.root,"roam","staging"),worktreeCommand:null,resolveCommonRepository:async()=>repository,lastExportedSnapshot:async()=>null,verifiedArtifactPath:async()=>null},limits});
 const options=make(global,hub,journal),destination=make(target,box,targetJournal);
 target.db.prepare("INSERT INTO roam_repo_maps(repo_key,path,worktree_command_json) VALUES ('fixture-repo',?,NULL)").run(repository);
 return {options,destination,plan,home,git,base,sourceRoot,checkout,file};
}
describe("v0 real transfer",()=>{
 it.each(["authorize", "install"] as const)("a box disabled before moving-home replication refuses %s", async kind => {
  const f = await contextRelocateFixture();
  const plan = await f.prepare("v0-00000000-0000-4000-8000-000000000003" as RelocateId);
  const moving = contextMovingHome(plan);
  expect(await f.runtime.homes.compareAndSwap(plan.source, moving)).toMatchObject({ kind: "applied" });
  expect(await f.runtime.adapters.ports.stopSource(plan, moving)).toMatchObject({ ok: true });
  const captured = await f.runtime.adapters.ports.pullSource(plan);
  if (!captured.ok || !("sourceCuts" in captured.value)) throw new Error(JSON.stringify(captured));
  expect(await f.target.homes.read(movingSession)).toBeNull();
  f.setBoxEnabled(false);
  const request = { version: 1, kind, hubMachineId: origin, plan: { ...plan,
   sourcePlacement: { ...plan.sourcePlacement, nativeOrigin: null } }, ...(kind === "install" && {
   captured: captured.value, home: contextArrivalHome(plan), cuts: captured.value.sourceCuts,
  }) };
  expect(await f.boxCall(request)).toMatchObject({ ok: false, refusal: {
    code: "replication-disabled", nextStep: expect.stringContaining("spider roam enable"),
  } });
  expect(f.target.options.journal.read(plan.moveId)).toEqual([]);
  expect(existsSync(f.boxTranscript)).toBe(false);
  expect(readdirSync(f.arrival)).toEqual([]);
 });
 const longInstallMessage = "The install lock rejected the session. ".repeat(20);
 it.each([true, false])("checks exact session ownership after catalog-only replication (owner exists: %s)", async occupied => {
  const f = await contextRelocateFixture();
  let held: Awaited<ReturnType<typeof claimIdLock>> | undefined;
  const release = async () => {
   const lock = held;
   held = undefined;
   await lock?.release();
  };
  f.onClose(release);
  const lockRoot = join(f.box.root, "herdr");
  f.hooks(async (input, run) => {
   if (input.kind === "stage-transcript") {
    recordLocation(f.box.db, { sessionId: movingSession, stores: input.plan.destinationPlacement.stores, home: input.plan.source });
    if (occupied) {
     const startIdentity = handoff.processStartIdentity(process.pid);
     if (!startIdentity) throw new Error("Missing fixture process identity");
     held = await claimIdLock(lockRoot, movingSession, { pid: process.pid, startIdentity }, probeLocalProcess, { bootId: localBootId });
    }
   }
   return run();
  });
  try {
   const installed = await f.relocate();
   if (!occupied) {
    expect(installed).toMatchObject({ ok: true, value: { home: { machineId: receiver, state: "running" } } });
    expect(readFileSync(f.boxTranscript, "utf8")).toContain("same session history");
    expect(readdirSync(f.arrival)).toEqual([]);
    return;
   }
   expect(installed).toMatchObject({ ok: false, step: "push-destination", home: { state: "moving" }, refusal: {
    code: "install-failed", message: "The destination ID lock is occupied or uncertain.",
   } });
   expect((await inspectIdLock(lockRoot, movingSession))?.identity.pid).toBe(process.pid);
   expect(existsSync(f.boxTranscript)).toBe(false);
   expect(readdirSync(f.arrival)).toEqual([]);
   expect(f.launches).toEqual([]);
  } finally { await release(); }
  f.hooks(undefined);
  expect(await f.relocate()).toMatchObject({ ok: true, value: { home: { machineId: receiver, state: "running" } } });
 });
 it("does not publish stopped arrival membership if the location write fails", async () => {
  const f = await contextRelocateFixture({ stopped: true });
  let before: unknown;
  f.hooks(async (input, run) => {
   if (input.kind === "install") {
    before = f.membership(true);
    f.box.db.exec(`CREATE TEMP TRIGGER fail_location BEFORE INSERT ON roam_locations
      BEGIN SELECT RAISE(ABORT, 'Location write refused'); END;`);
   }
   return run();
  });
  const result = await f.relocate();
  expect(result).toMatchObject({ ok: false, step: "install-destination", home: { state: "moving", epoch: 3 },
   refusal: { code: "install-failed", message: "The receiving stores or exact transcript could not be proved before home commit." } });
  expect(before).toEqual({ epoch: 1, state: "retired" });
  expect(f.membership(true)).toEqual(before);
  expect(readLocal(f.box.db, "relocate-managed", movingSession)).toBeUndefined();
 });
 it("does not prove a moving source stopped from only its catalog row", async () => {
  const f=transferFixture();
  vi.spyOn(hcApi,"invokeCli").mockResolvedValue({terminals:[]});
  recordLocation(f.destination.globalDb,{sessionId:id,stores:["worktree:fixture-repo:fixture-workspace"],home:f.plan.source});
  const moving={...f.home,state:"moving" as const,epoch:4,destination:hub,moveId:f.plan.moveId};
  f.destination.homes.read=async()=>moving;
  await expect(createLocalIO(f.destination).writerBlockers(id,undefined,true)).rejects.toThrow("The session has no verifiable checkout");
  expect(await createLocalRuntime(f.destination).stop(id,moving)).toMatchObject({ok:false,refusal:{code:"stop-check-failed"}});
 });
 it.each([false, true])("keeps the moving-stop refusal when the journal fails (unwritable=%s)", async unwritable => {
  const f = transferFixture(), { io } = stopFixture();
  const moving = await f.options.homes.read(id);
  if (moving?.state !== "moving") throw new Error("fixture must have a moving home");
  io.tree = async () => { throw Object.assign(new Error("tree denied", {
   cause: Object.assign(new Error("access to /private/path"), { code: "EIO" }),
  }), { code: "EACCES" }); };
  beginLocalMove(f.plan, f.options);
  if (unwritable) vi.spyOn(f.options.journal, "record").mockImplementation(() => { throw new Error("journal unavailable"); });

  const stopped = await createLocalRuntime(f.options, io).stop(id, moving);
  const rows = f.options.journal.read(moving.moveId).filter(row => row.action === "relocate-stop-check-failed");
  if (!unwritable) expect(rows).toEqual([{ action: "relocate-stop-check-failed", result: {
   step: "stop-source", substep: "read-tree", at: 1, pid: 42, startIdentity: "pi-42",
   code: "EACCES", name: "Error", message: "tree denied",
   cause: { code: "EIO", name: "Error", message: "[private error message omitted]" },
  } }]);
  else expect(rows).toEqual([]);
  const db = openDbReadOnly(join(f.options.root, "journal.db"))!;
  try {
   expect(db.prepare("SELECT action FROM roam_operation_actions WHERE operation_id=?").all(moving.moveId))
    .toEqual(unwritable ? [] : [{ action: "relocate-stop-check-failed" }]);
  } finally { db.close(); }
  expect(stopped).toEqual({ ok: false, refusal: {
   code: "stop-check-failed", message: "The local session or its jobs could not be checked safely.",
   nextStep: "Close the local pi session and its jobs, then rerun relocate.",
  } });
 });
 it.each(["wait-exit", "wait-terminal"])("keeps the Stop timeout and records the last shutdown check at %s", async substep => {
  const f = stopFixture();
  const moving = { sessionId: id, machineId: hub, epoch: 2, state: "moving" as const, destination: box, moveId: "v0-test" as RelocateId, updatedAt: 1 };
  // The owner exits at tick 20. The core can still report its terminal as live.
  const limit = substep === "wait-exit" ? 10 : 30;
  f.io.terminals = async () => [{ terminal: "t", state: "live", pid: 42, owned: true }];
  const failure = vi.fn();
  const time = { signal: new AbortController().signal, remaining: () => limit - f.clock.now(), close() {} };
  const stopped = await stopLocalSession(id, moving, f.io, f.clock, limit, undefined, failure, undefined, time);
  expect(stopped).toMatchObject({ ok: false, refusal: { code: "stop-timeout", message: expect.stringContaining(`Last step: ${substep} (PID 42).`) } });
  expect(failure).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
   substep, code: "ETIMEDOUT", pid: 42, shutdown: { delivered: false }, fallback: "delivered",
  }));
 });
 it("records the shutdown transport error and the rejected fallback signal", async () => {
  const f = transferFixture(), { io } = stopFixture();
  const moving = await f.options.homes.read(id);
  if (moving?.state !== "moving") throw new Error("fixture must have a moving home");
  beginLocalMove(f.plan, f.options);
  vi.spyOn(sessionSocket, "requestSessionControl").mockRejectedValue(Object.assign(new Error("socket unavailable"), { code: "ECONNREFUSED" }));
  io.shutdown = createLocalIO(f.options).shutdown;
  io.signal = async () => { throw Object.assign(new Error("signal denied"), { code: "EPERM" }); };

  await expect(createLocalRuntime(f.options, io).stop(id, moving)).resolves.toMatchObject({ ok: false, refusal: { code: "stop-check-failed" } });
  expect(f.options.journal.read(moving.moveId)).toEqual([{ action: "relocate-stop-check-failed", result: {
   step: "stop-source", substep: "fallback-signal", at: 1, pid: 42, startIdentity: "pi-42",
   code: "EPERM", name: "Error", message: "signal denied", fallback: { code: "EPERM" },
   shutdown: { delivered: false, transport: { code: "ECONNREFUSED", name: "Error", message: "socket unavailable" } },
  } }]);
 });
 it("records a moving-stop membership freeze failure separately", async () => {
  const f = transferFixture(), { io } = stopFixture();
  const moving = await f.options.homes.read(id);
  if (moving?.state !== "moving") throw new Error("fixture must have a moving home");
  beginLocalMove(f.plan, f.options);
  io.inspect = async () => null;
  io.terminals = async () => [];
  recordLocation(f.options.globalDb, { sessionId: id, stores: ["global"], home: moving });
  f.options.globalDb.prepare("UPDATE roam_locations SET stores_json=? WHERE session_id=?").run("{", id);

  await expect(createLocalRuntime(f.options, io).stop(id, moving)).resolves.toMatchObject({ ok: false, refusal: { code: "stop-check-failed" } });
  expect(f.options.journal.read(moving.moveId)).toEqual([{ action: "relocate-stop-check-failed", result: expect.objectContaining({
   step: "stop-source", substep: "freeze-membership", at: 1, pid: null, startIdentity: null, name: "SyntaxError",
  }) }]);
 });
 it("keeps an unknown move's diagnostic local", async () => {
  const f = transferFixture(), { io } = stopFixture();
  const moving = await f.options.homes.read(id);
  if (moving?.state !== "moving") throw new Error("fixture must have a moving home");
  io.tree = async () => { throw Object.assign(new Error("tree denied"), { code: "EACCES" }); };

  await expect(createLocalRuntime(f.options, io).stop(id, moving)).resolves.toMatchObject({ ok: false, refusal: { code: "stop-check-failed" } });
  expect(f.options.journal.lookupOperation!(moving.moveId)).toBeNull();
  expect(f.options.journal.read(moving.moveId)).toEqual([]);
  const db = openDbReadOnly(join(f.options.root, "journal.db"))!;
  try {
   const rows = db.prepare("SELECT result_json FROM roam_relocate_stop_checks WHERE move_id=?").all(moving.moveId) as { result_json: string }[];
   expect(rows.map(row => JSON.parse(row.result_json))).toEqual([{ step: "stop-source", substep: "read-tree", at: 1,
    pid: 42, startIdentity: "pi-42", name: "Error", code: "EACCES", message: "tree denied" }]);
  } finally { db.close(); }


 });
});
describe("local process probe", () => {
 it.each([
  {name: "exited", next: null, expected: {kind: "absent"}},
  {name: "reused its PID", next: "replacement", expected: {kind: "absent"}},
  {name: "remained unreadable", next: "original", expected: {kind: "unknown"}},
 ])("classifies a process that $name after a failed command read", async ({next, expected}) => {
  vi.spyOn(handoff, "processStartIdentity").mockReturnValueOnce("original").mockReturnValueOnce(next);
  vi.mocked(childProcess.execFileSync).mockImplementationOnce(() => { throw new Error("ps failed"); });

  expect(await probeLocalProcess(44)).toEqual(expected);
 });
 it("keeps an unreadable identity unknown after a failed command read", async () => {
  vi.spyOn(handoff, "processStartIdentity")
   .mockReturnValueOnce("original")
   .mockImplementationOnce(() => { throw new Error("identity unavailable"); });
  vi.mocked(childProcess.execFileSync).mockImplementationOnce(() => { throw new Error("ps failed"); });

  expect(await probeLocalProcess(44)).toEqual({kind: "unknown"});
 });
});
describe("v0 transfer stop boundary",()=>{
 it("finishes a move when Pi releases its ID lock during the first exit check", async () => {
  const f = stopFixture();
  const replica = createReplica("global", hub);
  fixtures.push(replica);
  const root = join(replica.root, "herdr");
  const moving = {sessionId: id, machineId: hub, epoch: 2, state: "moving" as const, destination: box, moveId: "v0-lock-release" as RelocateId, updatedAt: 1};
  const held = await claimIdLock(root, id, f.owner.identity, f.io.probe, {bootId: async () => f.owner.bootId});
  let exited = false;
  const liveProbe = f.io.probe;
  f.io.inspect = () => inspectIdLock(root, id);
  f.io.probe = pid => exited ? Promise.resolve({kind: "absent" as const}) : liveProbe(pid);
  f.io.terminals = async () => exited ? [] : [{terminal: "t", state: "live", pid: 42, owned: true}];
  f.io.removeStaleLock = async () => { throw new Error("Pi already released its lock"); };
  f.io.writerBlockers = vi.fn(async () => []);
  f.io.signal = async pid => {
   f.signals.push(pid);
   lockRead.after = async path => {
    if (!path.includes("/id-locks/")) return;
    lockRead.after = undefined;
    await held.release();
    exited = true;
   };
  };
  expect(await stopLocalSession(id, moving, f.io, f.clock, 30)).toEqual({ok: true, value: undefined});
  expect(f.signals).toEqual([42]);
  expect(f.io.writerBlockers).toHaveBeenCalledOnce();
  expect(f.clock.now()).toBe(0);
 });
 it("accepts pi exiting between its ownership check and signal", async () => {
  const f = stopFixture();
  const moving = {sessionId: id, machineId: hub, epoch: 2, state: "moving" as const, destination: box, moveId: "v0-test" as RelocateId, updatedAt: 1};
  let exited = false;
  const probe = f.io.probe;
  f.io.probe = async pid => {
   if (exited) { f.events.push("root-absent"); return {kind: "absent"}; }
   return probe(pid);
  };
  f.io.terminals = async () => exited ? [] : [{terminal: "t", state: "live", pid: 42, owned: true}];
  f.io.signal = async pid => {
   f.signals.push(pid);
   exited = true;
   throw Object.assign(new Error("process exited"), {code: "ESRCH"});
  };
  f.io.groupBlockers = async () => { f.events.push("group-check"); return []; };

  expect(await stopLocalSession(id, moving, f.io, f.clock, 30)).toEqual({ok: true, value: undefined});
  expect(f.signals).toEqual([42]);
  expect(f.events).toEqual(["shutdown", "root-absent", "group-check", "lock-free"]);
 });
 it("does not ignore a denied pi signal", async () => {
  const f = stopFixture();
  f.io.signal = async pid => {
   f.signals.push(pid);
   throw Object.assign(new Error("permission denied"), {code: "EPERM"});
  };

  expect(await stopLocalSession(id, null, f.io, f.clock, 30)).toMatchObject({ok: false, refusal: {code: "stop-check-failed"}});
  expect(f.signals).toEqual([42]);
  expect(f.events).not.toContain("lock-free");
 });
 it("does not report success when pi remains live after ESRCH", async () => {
  const f = stopFixture();
  f.io.inspect = async () => f.owner;
  f.io.probe = async () => ({kind: "live", startIdentity: "pi-42", pi: true});
  f.io.signal = async pid => {
   f.signals.push(pid);
   throw Object.assign(new Error("process exited"), {code: "ESRCH"});
  };

  expect(await stopLocalSession(id, null, f.io, f.clock, 30)).toMatchObject({
   ok: false, refusal: {code: "session-busy", message: expect.stringContaining("PID 42")},
  });
  expect(f.signals).toEqual([42]);
  expect(f.events).not.toContain("lock-free");
  expect(f.clock.now()).toBe(30);
 });
 it("refuses before signalling when any descendant is unreadable", async () => {
  const f = stopFixture();
  const first = {pid: 43, startIdentity: "tool-43", command: "bash"};
  const unreadable = {pid: 44, startIdentity: "tool-44", command: "worker"};
  f.io.tree = async () => ({descendants: [first, unreadable], groups: []});
  const probe = f.io.probe;
  f.io.probe = async pid => pid === first.pid
   ? {kind: "live", startIdentity: first.startIdentity, pi: false}
   : pid === unreadable.pid ? {kind: "unknown"} : probe(pid);
  const moving = {sessionId: id, machineId: hub, epoch: 2, state: "moving" as const, destination: box, moveId: "v0-test" as RelocateId, updatedAt: 1};

  expect(await stopLocalSession(id, moving, f.io, f.clock, 30)).toMatchObject({
   ok: false, refusal: {code: "session-busy", message: expect.stringContaining("PID 44")},
  });
  expect(f.signals).toEqual([]);
  expect(f.events).toEqual([]);
 });
 it("stops when signalling a descendant makes its child exit", async () => {
  const f = stopFixture();
  const parent = {pid: 43, startIdentity: "parent-43", command: "wrapper"};
  const child = {pid: 44, startIdentity: "child-44", command: "tool"};
  let parentLive = true, childLive = true, childWasProbed = false;
  f.io.tree = async () => ({descendants: [parent, child], groups: []});
  const probe = f.io.probe;
  f.io.probe = async pid => {
   if (pid === parent.pid) return parentLive ? {kind: "live", startIdentity: parent.startIdentity, pi: false} : {kind: "absent"};
   if (pid === child.pid) {
    if (!childLive) return childWasProbed ? {kind: "absent"} : {kind: "unknown"};
    childWasProbed = true;
    return {kind: "live", startIdentity: child.startIdentity, pi: false};
   }
   return probe(pid);
  };
  f.io.signal = async pid => {
   if (pid === child.pid && !childLive) throw Object.assign(new Error("process exited"), {code: "ESRCH"});
   f.signals.push(pid);
   if (pid === parent.pid) parentLive = childLive = false;
  };
  const moving = {sessionId: id, machineId: hub, epoch: 2, state: "moving" as const, destination: box, moveId: "v0-test" as RelocateId, updatedAt: 1};

  expect(await stopLocalSession(id, moving, f.io, f.clock, 30)).toEqual({ok: true, value: undefined});
  expect(f.signals).toEqual([43, 42]);
  expect(f.events).toContain("shutdown");
 });
 it("does not signal a descendant PID reused during shutdown", async () => {
  const f = stopFixture();
  const first = {pid: 43, startIdentity: "first-43", command: "wrapper"};
  const child = {pid: 44, startIdentity: "child-44", command: "tool"};
  let firstLive = true, childIdentity = child.startIdentity;
  f.io.tree = async () => ({descendants: [first, child], groups: []});
  const probe = f.io.probe;
  f.io.probe = async pid => {
   if (pid === first.pid) return firstLive ? {kind: "live", startIdentity: first.startIdentity, pi: false} : {kind: "absent"};
   if (pid === child.pid) return {kind: "live", startIdentity: childIdentity, pi: false};
   return probe(pid);
  };
  f.io.signal = async pid => {
   f.signals.push(pid);
   if (pid === first.pid) { firstLive = false; childIdentity = "replacement-44"; }
  };

  expect(await stopLocalSession(id, null, f.io, f.clock, 30)).toEqual({ok: true, value: undefined});
  expect(f.signals).toEqual([43, 42]);
 });
 it.each([["signal-children", 43], ["shutdown", 42]])("sends nothing when the time runs out just before %s", async (step, target) => {
  const f = stopFixture();
  const moving = { sessionId: id, machineId: hub, epoch: 2, state: "moving" as const, destination: box, moveId: "v0-test" as RelocateId, updatedAt: 1 };
  const child = { pid: 43, startIdentity: "child-43", command: "tool" };
  if (step === "signal-children") f.io.tree = async () => ({ descendants: [child], groups: [] });
  const probe = f.io.probe;
  f.io.probe = async pid => pid === child.pid ? { kind: "live", startIdentity: child.startIdentity, pi: false } : probe(pid);
  const shutdown = vi.spyOn(f.io, "shutdown");
  let left = 30;
  const time = { signal: new AbortController().signal, remaining: () => left, close() {} };
  const stopped = await stopLocalSession(id, moving, f.io, f.clock, 30, async () => { left = 0; return undefined; }, undefined, undefined, time);
  expect(stopped).toMatchObject({ ok: false, refusal: { code: "stop-timeout", message: expect.stringContaining(`Last step: ${step} (PID ${target}).`) } });
  expect(f.signals).toEqual([]);
  expect(shutdown).not.toHaveBeenCalled();
 });
 it.each([["shutdown", 42], ["wait-exit", 43]])("names what Stop was waiting for when the time runs out in %s", async (step, target) => {
  const f = stopFixture();
  const moving = { sessionId: id, machineId: hub, epoch: 2, state: "moving" as const, destination: box, moveId: "v0-test" as RelocateId, updatedAt: 1 };
  const child = { pid: 43, startIdentity: "child-43", command: "tool" };
  f.io.tree = async () => ({ descendants: [child], groups: [] });
  let left = 30, ended = false;
  f.io.probe = async pid => pid === child.pid ? { kind: "live", startIdentity: child.startIdentity, pi: false }
   : ended ? { kind: "absent" } : { kind: "live", startIdentity: "pi-42", pi: true };
  f.io.shutdown = async () => { if (step === "shutdown") left = 0; else ended = true; return { delivered: ended }; };
  f.io.pause = async () => { left = 0; };
  const time = { signal: new AbortController().signal, remaining: () => left, close() {} };
  const stopped = await stopLocalSession(id, moving, f.io, f.clock, 30, undefined, undefined, undefined, time);
  expect(stopped).toMatchObject({ ok: false, refusal: { code: "stop-timeout", message: expect.stringContaining(`Last step: ${step} (PID ${target}).`) } });
 });
 it("still names the process of the terminal it waits for after Pi released its lock", async () => {
  const f = stopFixture();
  const moving = { sessionId: id, machineId: hub, epoch: 2, state: "moving" as const, destination: box, moveId: "v0-test" as RelocateId, updatedAt: 1 };
  let left = 30, ended = false;
  f.io.terminals = async () => [{ terminal: "t", state: "live", pid: 42, owned: true }];
  f.io.inspect = async () => ended ? null : f.owner;
  f.io.probe = async () => ended ? { kind: "absent" } : { kind: "live", startIdentity: "pi-42", pi: true };
  f.io.shutdown = async () => { ended = true; return { delivered: true }; };
  f.io.pause = async () => { left = 0; };
  const time = { signal: new AbortController().signal, remaining: () => left, close() {} };
  expect(await stopLocalSession(id, moving, f.io, f.clock, 30, undefined, undefined, undefined, time))
   .toMatchObject({ ok: false, refusal: { code: "stop-timeout", message: expect.stringContaining("Last step: wait-terminal (PID 42).") } });
 });
 it("names no process when only another member of the process group is left", async () => {
  const f = stopFixture();
  const moving = { sessionId: id, machineId: hub, epoch: 2, state: "moving" as const, destination: box, moveId: "v0-test" as RelocateId, updatedAt: 1 };
  let left = 30, ended = false;
  f.io.tree = async () => ({ descendants: [], groups: [42] });
  f.io.groupBlockers = async () => ["PID 99 (tool)"];
  f.io.probe = async () => ended ? { kind: "absent" } : { kind: "live", startIdentity: "pi-42", pi: true };
  f.io.shutdown = async () => { ended = true; return { delivered: true }; };
  f.io.pause = async () => { left = 0; };
  const time = { signal: new AbortController().signal, remaining: () => left, close() {} };
  expect(await stopLocalSession(id, moving, f.io, f.clock, 30, undefined, undefined, undefined, time))
   .toMatchObject({ ok: false, refusal: { code: "stop-timeout", message: expect.stringMatching(/Last step: wait-exit\.$/) } });
 });
 it("names the home check when reading the home uses up the time", async () => {
  const f = transferFixture(), { io } = stopFixture();
  const moving = await f.options.homes.read(id);
  if (moving?.state !== "moving") throw new Error("fixture must have a moving home");
  beginLocalMove(f.plan, f.options);
  let left = 1_000;
  const read = f.options.homes.read.bind(f.options.homes);
  vi.spyOn(f.options.homes, "read").mockImplementation(async session => { const home = await read(session); left = 0; return home; });
  const time = { signal: new AbortController().signal, remaining: () => left, close() {} };
  expect(await createLocalRuntime(f.options, io).stop(id, moving, false, undefined, { time, async verifySource() {} }))
   .toMatchObject({ ok: false, refusal: { code: "stop-timeout", message: expect.stringContaining("Last step: verify-home.") } });
 });
 it("does not signal a descendant that becomes unreadable after preflight", async () => {
  const f = stopFixture();
  const first = {pid: 43, startIdentity: "first-43", command: "wrapper"};
  const child = {pid: 44, startIdentity: "child-44", command: "tool"};
  let firstSignalled = false;
  f.io.tree = async () => ({descendants: [first, child], groups: []});
  const probe = f.io.probe;
  f.io.probe = async pid => {
   if (pid === first.pid) return {kind: "live", startIdentity: first.startIdentity, pi: false};
   if (pid === child.pid) return firstSignalled ? {kind: "unknown"} : {kind: "live", startIdentity: child.startIdentity, pi: false};
   return probe(pid);
  };
  f.io.signal = async pid => { f.signals.push(pid); if (pid === first.pid) firstSignalled = true; };

  expect(await stopLocalSession(id, null, f.io, f.clock, 30)).toMatchObject({
   ok: false, refusal: {code: "session-busy", message: expect.stringContaining("PID 44")},
  });
  expect(f.signals).toEqual([43]);
 });
 it("ignores a descendant that is already absent", async () => {
  const f = stopFixture();
  const child = {pid: 43, startIdentity: "child-43", command: "tool"};
  f.io.tree = async () => ({descendants: [child], groups: []});
  const probe = f.io.probe;
  f.io.probe = async pid => pid === child.pid ? {kind: "absent"} : probe(pid);

  expect(await stopLocalSession(id, null, f.io, f.clock, 30)).toEqual({ok: true, value: undefined});
  expect(f.signals).toEqual([42]);
 });
 it("accepts a descendant exiting between its final check and signal", async () => {
  const f = stopFixture();
  const child = {pid: 43, startIdentity: "child-43", command: "tool"};
  let childLive = true;
  f.io.tree = async () => ({descendants: [child], groups: []});
  const probe = f.io.probe;
  f.io.probe = async pid => pid === child.pid
   ? childLive ? {kind: "live", startIdentity: child.startIdentity, pi: false} : {kind: "absent"}
   : probe(pid);
  f.io.signal = async pid => {
   if (pid === child.pid) {
    childLive = false;
    throw Object.assign(new Error("process exited"), {code: "ESRCH"});
   }
   f.signals.push(pid);
  };

  expect(await stopLocalSession(id, null, f.io, f.clock, 30)).toEqual({ok: true, value: undefined});
  expect(f.signals).toEqual([42]);
 });
 it("does not ignore a denied descendant signal", async () => {
  const f = stopFixture();
  const child = {pid: 43, startIdentity: "child-43", command: "tool"};
  f.io.tree = async () => ({descendants: [child], groups: []});
  const probe = f.io.probe;
  f.io.probe = async pid => pid === child.pid ? {kind: "live", startIdentity: child.startIdentity, pi: false} : probe(pid);
  f.io.signal = async pid => {
   if (pid === child.pid) throw Object.assign(new Error("permission denied"), {code: "EPERM"});
   f.signals.push(pid);
  };

  expect(await stopLocalSession(id, null, f.io, f.clock, 30)).toMatchObject({ok: false, refusal: {code: "stop-check-failed"}});
  expect(f.signals).toEqual([]);
 });
 it("counts an unreadable descendant as alive until the deadline", async () => {
  const f = stopFixture();
  const child = {pid: 43, startIdentity: "child-43", command: "tool"};
  let signalled = false;
  f.io.tree = async () => ({descendants: [child], groups: []});
  const probe = f.io.probe;
  f.io.probe = async pid => pid === child.pid
   ? signalled ? {kind: "unknown"} : {kind: "live", startIdentity: child.startIdentity, pi: false}
   : probe(pid);
  f.io.signal = async pid => { f.signals.push(pid); if (pid === child.pid) signalled = true; };

  expect(await stopLocalSession(id, null, f.io, f.clock, 30)).toMatchObject({
   ok: false, refusal: {code: "session-busy", message: expect.stringContaining("PID 43")},
  });
  expect(f.signals).toEqual([43, 42]);
  expect(f.events).not.toContain("lock-free");
  expect(f.clock.now()).toBe(30);
 });
 it("waits for verified tool descendants even after the locked pi exits", async () => {
  const f = stopFixture();
  const child = {pid: 43, startIdentity: "tool-43", command: "bash"};
  f.io.tree = async () => ({descendants:[child],groups:[]});
  f.io.terminals = async () => (await f.io.inspect(id)) ? [{state: "live", terminal: "t", pid: 42, owned: true}] : [];
  const probe = f.io.probe;
  let ticks = 0;
  f.io.probe = async pid => pid === child.pid
   ? ticks < 3 ? {kind: "live", startIdentity: child.startIdentity, pi: false} : {kind: "absent"}
   : probe(pid);
  const pause = f.io.pause;
  f.io.pause = async ms => { ticks++; await pause(ms); };
  expect(await stopLocalSession(id, null, f.io, f.clock, 30)).toEqual({ok: true, value: undefined});
  expect(f.signals).toEqual([43, 42]);
  expect(ticks).toBe(3);
 });
 it("does not acknowledge stop while an observed tool process group still has a writer", async () => {
  const f = stopFixture();
  f.io.tree = async () => ({descendants: [], groups: [43]});
  f.io.groupBlockers = async groups => groups.includes(43) ? ["PID 44 (bash)"] : [];
  const result = await stopLocalSession(id, null, f.io, f.clock, 30);
  expect(result).toMatchObject({ok: false, refusal: {code: "session-busy", message: expect.stringContaining("PID 44 (bash)"), nextStep: "Close these, then rerun relocate."}});
  expect(f.signals).toEqual([42]);
 });
 it.each([false,true])("signals an admitted Pi with no matching terminal only if its birth matches (reused=%s)", async reused => {
  const f = stopFixture();
  f.io.terminals = async () => [];
  if (reused) f.io.probe = async () => ({kind:"live",startIdentity:"different-birth",pi:true});
  const result = await stopLocalSession(id,null,f.io,f.clock,30);
  // A different birth proves that the owner is gone. Its number now belongs to another process.
  expect(result).toEqual({ok:true,value:undefined});
  expect(f.signals).toEqual(reused ? [] : [42]);
 });
 it.each(["tool", "Pi", "unverified ancestry", "reused PID"] as const)("a move escalates only for a verified surviving tool: %s", async kind => {
  const f = stopFixture();
  const child = {pid:43,startIdentity:"tool-43",command:kind === "Pi" ? "pi" : "node",
   ...(kind === "unverified ancestry" ? {ancestryVerified:false as const} : {})};
  const probe = f.io.probe, signals: Array<[number,string]> = [];
  let childLive = true;
  f.io.tree = async () => ({descendants:[child],groups:[]});
  f.io.probe = async pid => pid !== child.pid ? probe(pid) : childLive ? {kind:"live",pi:kind === "Pi",
   startIdentity:kind === "reused PID" && f.clock.now() >= 20 ? "replacement" : child.startIdentity} : {kind:"absent"};
  f.io.signal = async (pid, signal) => {
   signals.push([pid,signal]);
   if (pid === child.pid && signal === "SIGKILL") childLive = false;
  };
  const moving = {sessionId:id,machineId:hub,epoch:2,state:"moving" as const,destination:box,moveId:"v0-test" as RelocateId,updatedAt:1};
  const result = await stopLocalSession(id,moving,f.io,f.clock,50);
  if (kind === "tool" || kind === "reused PID") expect(result).toEqual({ok:true,value:undefined});
  else expect(result).toMatchObject({ok:false,refusal:{code:"session-busy"}});
  expect(signals.filter(([, signal]) => signal === "SIGKILL")).toEqual(kind === "tool" ? [[43,"SIGKILL"]] : []);
 });
 it("stops a blocked Spider launch that never acquired the ID lock", async () => {
  const f = stopFixture();
  let live = true;
  f.io.inspect = async () => null;
  f.io.terminals = async () => live ? [{terminal:"t",state:"live",pid:42,owned:true}] : [];
  f.io.probe = async () => live ? {kind:"live",startIdentity:"pi-42",pi:true} : {kind:"absent"};
  f.io.signal = async pid => { f.signals.push(pid); live = false; };
  const moving = {sessionId:id,machineId:hub,epoch:2,state:"moving" as const,destination:box,moveId:"v0-blocked" as RelocateId,updatedAt:1};
  expect(await stopLocalSession(id,moving,f.io,f.clock,30)).toEqual({ok:true,value:undefined});
  expect(f.signals).toEqual([42]);
 });
 it.each(["reused pid", "other lock", "unowned terminal"])("does not signal a lockless launch when it finds %s", async fault => {
  const f = stopFixture();
  let checked = false;
  f.io.inspect = async () => checked && fault === "other lock" ? {...f.owner,identity:{pid:99,startIdentity:"other"}} : null;
  f.io.terminals = async () => [{terminal:"t",state:"live",pid:42,owned: fault === "unowned terminal" ? undefined : true}];
  f.io.probe = async () => ({kind:"live",startIdentity:checked && fault === "reused pid" ? "other" : "pi-42",pi:true});
  f.io.tree = async () => { checked = true; return {descendants:[],groups:[]}; };
  expect(await stopLocalSession(id,null,f.io,f.clock,30)).toMatchObject({ok:false,refusal:{code:"session-busy"}});
  expect(f.signals).toEqual([]);
 });
 it("waits for the ID lock after a successful moving-home shutdown", async () => {
  const f = stopFixture();
  const moving = {sessionId: id, machineId: hub, epoch: 2, state: "moving" as const, destination: box, moveId: "v0-test" as RelocateId, updatedAt: 1};
  let shutdownId: string | undefined;
  f.io.shutdown = async operation => { shutdownId = operation.id; f.events.push("shutdown"); return { delivered: true }; };

  expect(await stopLocalSession(id, moving, f.io, f.clock, 30)).toEqual({ok: true, value: undefined});
  expect(shutdownId).toBe("v0-test-shutdown");
  expect(f.signals).toEqual([]);
  expect(f.events).toEqual(["shutdown", "wait", "wait", "lock-free"]);
 });
 it("shutdown fallback waits for the ID lock",async()=>{
  const f=stopFixture();let capture=false;
  const done=stopLocalSession(id,null,f.io,f.clock,30).then(r=>{if(r.ok){capture=true;f.events.push("capture");}return r;});
  expect(capture).toBe(false);
  expect(await done).toEqual({ok:true,value:undefined});
  expect(f.signals).toEqual([42]);
  expect(f.events).toContain("lock-free");
  expect(f.events.indexOf("capture")).toBeGreaterThan(f.events.indexOf("lock-free"));
  expect(f.events.filter(e=>e==="wait")).toHaveLength(2);
 });
 it.each([true,false])("waits for the stopped terminal to clear within the deadline (clears=%s)",async clears=>{
  const f = stopFixture();
  const pause = f.io.pause;
  let ticks = 0;
  f.io.pause = async ms => { ticks++; await pause(ms); };
  f.io.terminals = async () => clears && ticks >= 3 ? [] : [{terminal:"t",state:"live",pid:42,owned:true}];
  const result = await stopLocalSession(id,null,f.io,f.clock,30);
  if (clears) expect(result).toEqual({ok:true,value:undefined});
  else expect(result).toMatchObject({ok:false,refusal:{code:"session-busy",message:expect.stringContaining("PID 42")}});
  expect(f.signals).toEqual([42]);
  expect(ticks).toBe(3);
 });
 it("changed lock owner is never signalled",async()=>{
  const f=stopFixture();let reads=0;
  f.io.inspect=async()=>++reads===1?f.owner:{...f.owner,identity:{pid:99,startIdentity:"replacement"}};
  expect((await stopLocalSession(id,null,f.io,f.clock,30)).ok).toBe(false);
  expect(f.signals).toEqual([]);
 });
 it("unknown owner prevents capture",async()=>{
  const f=stopFixture();f.io.probe=async()=>({kind:"unknown"});
  expect((await stopLocalSession(id,null,f.io,f.clock,30)).ok).toBe(false);
  expect(f.signals).toEqual([]);
 });
 it("a failed exit wait leaves capture unavailable",async()=>{
  const f=stopFixture();f.io.pause=async()=>{throw new Error("deadline");};
  expect(await stopLocalSession(id,null,f.io,f.clock,30)).toMatchObject({ok:false,refusal:{code:"stop-check-failed"}});
  expect(f.signals).toEqual([42]);
 });
});
