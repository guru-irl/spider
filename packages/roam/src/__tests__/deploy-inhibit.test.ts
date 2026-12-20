import { createHash } from "node:crypto";
import { chmodSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { expect, it, onTestFinished, vi } from "vitest";
import * as admission from "../deploy-admission";
import { scratchDbPath } from "@spider/db-core/testutil";
import { deployFakes } from "./deploy-fakes";
import { grantService, hasServicePermit, readAdmission, setAdmission } from "../deploy-admission";
import { beginPause, endPause, readPauseGeneration } from "../maintenance";
import { createDeployManagerPorts, createManagerJobs, type Job } from "../maintenance-jobs";
import { renderSupervisorUnit } from "../systemd";
import { canonicalJson, type Stage } from "../deploy-wire";
import { callPinnedCore, createCoreProbe, createPlatformRestarterPorts, createRestarterControl, inspectCrontab, inspectManagerRestarters, parseCoreLockDescriptors, proveCoreDirectory, proveDeployOwner, syncTerminalKeep, terminalRestarters, type RestarterInventory, type RestarterPorts } from "../deploy-inhibit";

const run = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const captureAt:Stage["manifest"]["from"] = {run, action:"a".repeat(64), slot:"act"};
function replaceFixtureFile(path:string, data:string):void {
  const staged = `${path}.next`;
  writeFileSync(staged,data,{mode:0o600,flag:"wx"});
  renameSync(staged,path);
}

function restarterFixture() {
  const f = fixture();
  const site = {...f.site, runDir:join(f.site.root,"runs")};
  mkdirSync(join(site.runDir,run,captureAt.action,captureAt.slot), {recursive:true, mode:0o700});
  const inventory:RestarterInventory = {machine:site.machine, boot:"boot-1", core:{id:"core-1",socket:join(f.site.root,"core.sock")}, owner:null,unknown:[],
    entries:[{id:"unit",label:f.saved.label,kind:"service",definition:f.definition,identity:`${f.saved.mode}:${f.saved.definitionSha256}`,owned:true,session:null,enabled:true,loaded:true,active:true,masked:false,queued:false,recovery:true,pid:123,birth:"linux:111"}]};
  const ports:RestarterPorts = {async inventory() { return structuredClone(inventory); }, async inhibit(_site, prior) {
    const row = inventory.entries.find(entry => entry.id === prior.id);
    if (!row) throw Error("missing");
    Object.assign(row,{enabled:false,recovery:false,queued:false,...(row.kind === "timer" ? {active:false} : {})});
  }, async restore(_site, prior) {
    const row = inventory.entries.find(entry => entry.id === prior.id);
    if (!row) throw Error("missing");
    Object.assign(row,prior);
  }};
  const slotFor = (action:string, selectedSlot = "act"):Stage["manifest"]["from"] => {
    const at = {run,action:action.repeat(64),slot:selectedSlot};
    mkdirSync(join(site.runDir,run,at.action,at.slot), {recursive:true, mode:0o700});
    return at;
  };
  return {...f, site, inventory, ports, slotFor, apiControl:createRestarterControl(ports)};
}


function fixture() {
  const root = mkdtempSync(join(dirname(scratchDbPath("deploy-inhibit")), "deploy-inhibit-"));
  onTestFinished(() => rmSync(root, {recursive:true, force:true}));
  const site = {...deployFakes().site, root};
  mkdirSync(join(root, "roam"), {mode:0o700});
  writeFileSync(join(root, "roam", "config.json"), "{}", {mode:0o600});
  const directory = join(root, "units");
  mkdirSync(directory, {mode:0o700});
  const label = "spider-roam-supervisor.service", node = join(root, "node"), program = join(root, "supervisor.mjs");
  writeFileSync(node, "", {mode:0o700});
  const definition = renderSupervisorUnit({node, supervisor:program, coreUnit:"core.service", globalRoot:root});
  writeFileSync(join(directory, label), definition, {mode:0o600});
  const saved:Job = {mode:"supervisor", label, definitionSha256:createHash("sha256").update(definition).digest("hex"), node, path:"/bin", active:true, pid:123, birth:"linux:111"};
  let started = false;
  const response = (text:string) => ({code:0, stdout:Buffer.from(text), stderr:Buffer.alloc(0)});
  const manager = {platform:"linux" as const, directory, uid:process.getuid!(), async run(argv:readonly string[]) {
    if (argv[0] === "/usr/bin/crontab") return {code:1,stdout:Buffer.alloc(0),stderr:Buffer.from("crontab: no crontab for fixture\n")};
    if (argv[0] === "/usr/bin/systemctl" && argv[2] === "show") {
      const target = argv[3];
      if (argv[4] === "--property=Id,UnitFileState,LoadState,ActiveState,MainPID,Job,Restart") return response(`Id=${label}\nUnitFileState=enabled\nLoadState=loaded\nActiveState=${started ? "active" : "inactive"}\nMainPID=${started ? 456 : 0}\nJob=\nRestart=on-failure\n`);
      if (target !== label) return response(`Id=${target}\nLoadState=not-found\nActiveState=inactive\nMainPID=0\nFragmentPath=\nDropInPaths=\nNeedDaemonReload=no\nTransient=no\n`);
      return response(`Id=${label}\nLoadState=loaded\nActiveState=${started ? "active" : "inactive"}\nMainPID=${started ? 456 : 0}\nFragmentPath=${join(directory,label)}\nDropInPaths=\nNeedDaemonReload=no\nTransient=no\n`);
    }
    if (argv[0] === "/usr/bin/systemctl" && argv[2] === "start") { started = true; return response(""); }
    if (argv[0] === "/bin/ps") return response(started ? "1\n456\n" : "1\n");
    if (argv[0] === "/usr/bin/stat") return response(String(process.getuid!()));
    if (argv[0] === "/usr/bin/readlink") return response(node);
    if (argv[0] === "/bin/cat" && argv[1].endsWith("/stat")) return response(`456 (node) ${["S", ...Array(18).fill("0"), "222"].join(" ")}\n`);
    if (argv[0] === "/bin/cat" && argv[1].endsWith("/cmdline")) return response(`${node}\0${program}\0`);
    if (argv[0] === "/bin/cat" && argv[1].endsWith("/environ")) return response(`PATH=/bin\0SPIDER_GLOBAL_ROOT=${root}\0`);
    throw Error("unexpected manager request");
  }};
  const api = createManagerJobs(manager);
  return {site, saved, definition, api, manager, isStarted:() => started};
}

it("reads independent systemd state bits through a synthetic manager", async () => {
  const f = fixture(), job = {...f.saved,active:false as const,pid:null,birth:null}, calls:string[][] = [];
  const manager = {platform:"linux" as const,uid:process.getuid!(),directory:join(f.site.root,"units"),async run(argv:readonly string[]) {
    calls.push([...argv]);
    const text = `Id=${job.label}\nUnitFileState=enabled\nLoadState=loaded\nActiveState=inactive\nMainPID=0\nJob=\nRestart=on-failure\n`;
    return {code:0,stdout:Buffer.from(text),stderr:Buffer.alloc(0)};
  }};
  const rows = await inspectManagerRestarters(f.site.root,[job],manager);
  expect(rows).toHaveLength(1);
  expect(rows[0]).toMatchObject({label:job.label,kind:"service",enabled:true,loaded:true,active:false,masked:false,queued:false,recovery:true,pid:null,birth:null});
  expect(createHash("sha256").update(rows[0].definition).digest("hex")).toBe(job.definitionSha256);
  expect(calls.every(args => args[0] === "/usr/bin/systemctl" && args[2] === "show")).toBe(true);
});

it("inventories both systemd generations independently", async () => {
  const f = fixture(), directory = join(f.site.root,"units"), program = join(f.site.root,"supervisor.mjs");
  const v0Definition = renderSupervisorUnit({node:f.saved.node,supervisor:program,coreUnit:"core.service",globalRoot:f.site.root,mode:"v0"});
  const v0Label = "spider-roam-supervisor-v0.service";
  writeFileSync(join(directory,v0Label),v0Definition,{mode:0o600});
  const jobs:Job[] = [{...f.saved,active:false,pid:null,birth:null},{...f.saved,mode:"supervisor-v0",label:v0Label,definitionSha256:createHash("sha256").update(v0Definition).digest("hex"),active:false,pid:null,birth:null}];
  const manager = {platform:"linux" as const,uid:process.getuid!(),directory,async run(argv:readonly string[]) {
    const label = argv[3], enabled = label === v0Label ? "disabled" : "enabled";
    return {code:0,stdout:Buffer.from(`Id=${label}\nUnitFileState=${enabled}\nLoadState=loaded\nActiveState=inactive\nMainPID=0\nJob=\nRestart=on-failure\n`),stderr:Buffer.alloc(0)};
  }};
  const rows = await inspectManagerRestarters(f.site.root,jobs,manager);
  expect(rows.map(row => [row.label,row.enabled])).toEqual([[v0Label,false],[f.saved.label,true]]);
});

it("does not treat an active masked systemd unit as restart-free", async () => {
  const f = fixture(), job = f.saved;
  const manager = {platform:"linux" as const,uid:process.getuid!(),directory:join(f.site.root,"units"),async run(_argv:readonly string[]) {
    return {code:0,stdout:Buffer.from(`Id=${job.label}\nUnitFileState=masked\nLoadState=masked\nActiveState=active\nMainPID=${job.pid}\nJob=\nRestart=always\n`),stderr:Buffer.alloc(0)};
  }};
  const [row] = await inspectManagerRestarters(f.site.root,[job],manager);
  expect(row).toMatchObject({masked:true,enabled:false,active:true,recovery:true,pid:job.pid});
});

it("reads independent launchd state bits through a synthetic manager", async () => {
  const f = fixture(), directory = join(f.site.root,"units"), label = "com.synthetic.hub", definition = "<plist><dict><key>KeepAlive</key><true/></dict></plist>\n";
  writeFileSync(join(directory,`${label}.plist`),definition,{mode:0o600});
  const job = {...f.saved,mode:"hub" as const,label,definitionSha256:createHash("sha256").update(definition).digest("hex"),active:false as const,pid:null,birth:null};
  const manager = {platform:"darwin" as const,uid:process.getuid!(),directory,async run(argv:readonly string[]) {
    expect(argv[0]).toBe("/bin/launchctl");
    const value = argv[1] === "print-disabled" ? `disabled services = {\n\"${label}\" => disabled\n}\n` : `gui/${process.getuid!()}/${label} = {\n\tstate = waiting\n}\n`;
    return {code:0,stdout:Buffer.from(value),stderr:Buffer.alloc(0)};
  }};
  const [row] = await inspectManagerRestarters(f.site.root,[job],manager);
  expect(row).toMatchObject({label,enabled:false,loaded:true,active:false,masked:false,queued:false,recovery:true,definition});
});

it("classifies crontabs without running any scheduled work", async () => {
  let code = 1, out = "", err = "crontab: no crontab for fixture\n";
  const manager = {platform:"linux" as const,uid:process.getuid!(),directory:"/synthetic",async run(argv:readonly string[]) {
    expect(argv).toEqual(["/usr/bin/crontab","-l"]);
    return {code,stdout:Buffer.from(out),stderr:Buffer.from(err)};
  }};
  expect(await inspectCrontab(manager)).toEqual([]);
  code = 0; err = ""; out = "# comment\n\n";
  expect(await inspectCrontab(manager)).toEqual([]);
  out = "* * * * * /fixture/task\n";
  expect(await inspectCrontab(manager)).toEqual(["crontab-active"]);
  code = 1; err = "permission denied"; out = "";
  expect(await inspectCrontab(manager)).toEqual(["crontab-unavailable"]);
});

it("runs a synthetic deploy manager with a clean environment", async () => {
  const root = mkdtempSync(join(tmpdir(),"manager-")), site = {...deployFakes().site,root}, binary = join(root,"manager");
  onTestFinished(() => rmSync(root,{recursive:true,force:true}));
  mkdirSync(join(root,"roam"),{mode:0o700});
  writeFileSync(binary,"#!/bin/sh\n/usr/bin/env\nprintf 'MANAGER_ARG=%s\\n' \"$*\"\n",{mode:0o700});
  writeFileSync(join(root,"roam","machine.json"),JSON.stringify({machineId:site.machine}),{mode:0o600});
  writeFileSync(join(root,"roam","config.json"),JSON.stringify({enabled:true,role:"box",machineId:site.machine,hubMachineId:"00000000-0000-4000-8000-000000000001",coreUnit:"fixture.service"}),{mode:0o600});
  vi.stubEnv("SPIDER_TEST_FIXTURE_CHECKOUT",process.cwd());
  vi.stubEnv("SPIDER_TEST_ROAM_LAUNCHCTL",binary); vi.stubEnv("SPIDER_TEST_ROAM_SYSTEMCTL",binary);
  vi.stubEnv("NODE_OPTIONS","--not-a-real-node-option"); vi.stubEnv("LD_PRELOAD","/synthetic/not-a-library");
  onTestFinished(() => { vi.unstubAllEnvs(); });
  const result = await createDeployManagerPorts(site).run(["/usr/bin/systemctl","--user","show","fixture.service"]);
  const text = result.stdout.toString("utf8");
  expect(result.code).toBe(0);
  expect(text).toContain("MANAGER_ARG=--user show fixture.service\n");
  expect(text).not.toContain("NODE_OPTIONS=");
  expect(text).not.toContain("LD_PRELOAD=");
  expect(text).not.toContain("DBUS_SESSION_BUS_ADDRESS=");
});

it("queries only the pinned core over a synthetic local socket", async () => {
  const root = mkdtempSync(join(tmpdir(),"c-")), path = join(root,"s");
  const methods:string[] = [];
  const server = createServer(connection => {
    let buffer = "";
    connection.on("data",data => {
      buffer += data.toString();
      for (let at = buffer.indexOf("\n"); at >= 0; at = buffer.indexOf("\n")) {
        const line = buffer.slice(0,at); buffer = buffer.slice(at+1);
        const request = JSON.parse(line) as {id:number;method:string};
        methods.push(request.method);
        const result = request.method === "hello" ? {generation:1,core:{id:"core-1"},framed:false,methods:["events.subscribe","terminal.keep"]}
          : {seq:1,terminals:[],channel:null};
        connection.write(JSON.stringify({jsonrpc:"2.0",id:request.id,result})+"\n");
      }
    });
  });
  onTestFinished(async () => { if (server.listening) await new Promise<void>(resolve => server.close(() => resolve())); rmSync(root,{recursive:true,force:true}); });
  await new Promise<void>((resolve,reject) => {server.once("error",reject); server.listen(path,resolve);});
  expect(await callPinnedCore(path,"core-1","events.subscribe",{})).toEqual({seq:1,terminals:[],channel:null});
  expect(methods).toEqual(["hello","events.subscribe"]);
  await expect(callPinnedCore(path,"other-core","events.subscribe",{})).rejects.toThrow();
  expect(methods).toEqual(["hello","events.subscribe","hello"]);
  await expect(callPinnedCore(path,"core-1","terminal.keep" as "events.subscribe",{terminal:"t1",keep:false})).rejects.toThrow();
  expect(methods).toEqual(["hello","events.subscribe","hello"]);
  chmodSync(root,0o755);
  await expect(callPinnedCore(path,"core-1","events.subscribe",{})).rejects.toThrow();
  expect(methods).toEqual(["hello","events.subscribe","hello"]);
});

it("times out a pinned core that never answers", async () => {
  const root = mkdtempSync(join(tmpdir(),"c-")), path = join(root,"s");
  let closePeer = () => {};
  let connected!:() => void;
  const accepted = new Promise<void>(resolve => { connected = resolve; });
  const server = createServer(peer => { closePeer = () => peer.destroy(); peer.once("data",() => connected()); });
  onTestFinished(async () => { vi.useRealTimers(); closePeer(); if (server.listening) await new Promise<void>(resolve => server.close(() => resolve())); rmSync(root,{recursive:true,force:true}); });
  await new Promise<void>((resolve,reject) => {server.once("error",reject); server.listen(path,resolve);});
  vi.useFakeTimers();
  let settled = false;
  const call = callPinnedCore(path,"core-1","server.status",{}).then(() => {settled = true;},() => {settled = true;});
  await accepted;
  await vi.advanceTimersByTimeAsync(5_001);
  expect(settled).toBe(true);
  await call;
});

it("parses only complete core-lock descriptors from synthetic lsof output", () => {
  const output = Buffer.from("p123\0\nf10\0D0x123\0i456\0n/synthetic/core.lock\0\nf11\0i0t42\0n/synthetic/other\0\n");
  expect(parseCoreLockDescriptors(output,123)).toEqual([{path:"/synthetic/core.lock",dev:0x123n,ino:456n}]);
  expect(() => parseCoreLockDescriptors(Buffer.from("p123\0\nf10\0n/synthetic/core.lock\0\n"),123)).toThrow();
  expect(() => parseCoreLockDescriptors(output,124)).toThrow();
});

it("probes a core process using only synthetic manager replies", async () => {
  const uid = process.getuid!(), calls:string[][] = [];
  const manager = {platform:"darwin" as const,uid,directory:"/synthetic",async run(argv:readonly string[]) {
    calls.push([...argv]);
    let output:string;
    if (argv[0] === "/bin/ps" && argv[4] === "uid=") output = `${uid}\n`;
    else if (argv[0] === "/bin/ps" && argv[4] === "lstart=") output = "Mon Jan  1 01:02:03 2024\n";
    else if (argv[0] === "/usr/sbin/lsof") output = "p123\0\nf10\0D0x123\0i456\0n/synthetic/core.lock\0\n";
    else throw Error("unexpected probe");
    return {code:0,stdout:Buffer.from(output),stderr:Buffer.alloc(0)};
  }};
  const probe = createCoreProbe({socket:"/synthetic/core.sock",coreId:"core-1"},manager);
  expect(await probe.birth(123)).toBe("posix:Mon Jan  1 01:02:03 2024");
  expect(await probe.descriptors(123)).toEqual([{path:"/synthetic/core.lock",dev:0x123n,ino:456n}]);
  expect(calls.some(args => args[0] === "/usr/sbin/lsof")).toBe(true);
});

it("binds a core's state directory to its pinned socket and open lock", async () => {
  const f = fixture(), state = join(f.site.root,"core-state"), lock = join(state,"core.lock"), route = {socket:join(f.site.root,"core.sock"),coreId:"core-1"};
  mkdirSync(state,{mode:0o700});
  writeFileSync(lock,route.socket,{mode:0o600});
  writeFileSync(join(state,"core.json"),JSON.stringify({id:route.coreId,name:"synthetic"}),{mode:0o600});
  const stat = lstatSync(lock,{bigint:true});
  let inode = stat.ino;
  const ports = {async status() {return {core:{id:route.coreId},pid:123};},async birth() {return "birth-core";},
    async descriptors() {return [{path:lock,dev:stat.dev,ino:inode}];}};
  expect(await proveCoreDirectory(route,ports)).toBe(state);
  inode += 1n;
  await expect(proveCoreDirectory(route,ports)).rejects.toThrow();
  inode = stat.ino;
  replaceFixtureFile(join(state,"core.json"),JSON.stringify({id:"other-core",name:"synthetic"}));
  await expect(proveCoreDirectory(route,ports)).rejects.toThrow();
});

it("syncs and verifies the exact terminal keep bit in a synthetic registry", () => {
  const f = fixture(), state = join(f.site.root,"core-state"), file = join(state,"terminals.json");
  mkdirSync(state,{mode:0o700});
  writeFileSync(file,JSON.stringify({next_id:2,terminals:{"1":{address:"t1",created_ms:10,keep:false}}}),{mode:0o600});
  expect(() => syncTerminalKeep(state,"t1",10,false)).not.toThrow();
  expect(() => syncTerminalKeep(state,"t1",10,true)).toThrow();
  expect(() => syncTerminalKeep(state,"t1",11,false)).toThrow();
  expect(() => syncTerminalKeep(state,"t2",10,false)).toThrow();
});

it("classifies a kept terminal from a proved identity binding", () => {
  const session = "cccccccc-cccc-4ccc-8ccc-cccccccccccc";
  const terminal = (address:string,pid:number,labels:Record<string,string>) => ({address,pid,labels,state:"live",keep:true,created_ms:10,identity:"terminal",argv:["/bin/zsh"],cwd:"/home/fixture"});
  const rows = terminalRestarters("core-1",{seq:5,channel:null,terminals:[terminal("t1",123,{"spider.session":session}),terminal("t2",456,{}),terminal("t3",789,{})]},
    [{session,address:"t1",core:"core-1",createdAt:10,pid:123,birth:"birth-123"},{session:null,address:"t3",core:"core-1",createdAt:10,pid:789,birth:"birth-789"}]);
  expect(rows.map(row => ({id:row.id,owned:row.owned,session:row.session,recovery:row.recovery}))).toEqual([
    {id:"t1",owned:true,session,recovery:true},
    {id:"t2",owned:false,session:null,recovery:true},
    {id:"t3",owned:true,session:null,recovery:true},
  ]);
});

it("does not report normal admission during an active pause", async () => {
  const f = fixture();
  await beginPause(f.site.root,run);
  expect((await readAdmission(f.site.root)).state).toBe("invalid");
  await setAdmission(f.site.root,run,"closed");
  expect(await readAdmission(f.site.root)).toMatchObject({state:"valid",mode:"closed",run});
});

it("saves the exact snapshot in the producing action slot", async () => {
  const f = restarterFixture();
  const ref = await f.apiControl.restarters(f.site, captureAt);
  expect(ref.name).toBe("external.json");
  const bytes = readFileSync(join(f.site.runDir,run,captureAt.action,captureAt.slot,ref.name));
  expect(ref.bytes).toBe(bytes.length);
  expect(ref.sha256).toBe(createHash("sha256").update(bytes).digest("hex"));
  expect(JSON.parse(bytes.toString()).inventory.entries[0].definition).toBe(f.definition);
});

it("keeps the production adapter fenced when terminal and other backends are missing", async () => {
  const f = restarterFixture(), route = {socket:join(f.site.root,"core.sock"),coreId:"core-1"};
  const ports = createPlatformRestarterPorts(f.site,route,{manager:f.manager,async boot() {return "boot-1";}});
  const control = createRestarterControl(ports), prior = await control.restarters(f.site,captureAt);
  const saved = JSON.parse(readFileSync(join(f.site.runDir,run,captureAt.action,captureAt.slot,prior.name),"utf8"));
  expect(saved.inventory.entries).toHaveLength(1);
  expect(saved.inventory.entries[0]).toMatchObject({label:f.saved.label,enabled:true,active:false,recovery:true});
  expect(saved.inventory.unknown).toContain("herdr-terminal-keep");
  expect(saved.inventory.unknown).toContain("core-unverified");
  expect(saved.inventory.unknown).toContain("other-restarter-kinds");
  await setAdmission(f.site.root,run,"closed");
  expect(await control.inhibit(f.site,prior,captureAt,f.slotFor("b"))).toEqual({ok:false,reason:"restarter-unknown"});
});

it("reports unsupported restarters and holds before any effect", async () => {
  const f = restarterFixture();
  Object.assign(f.inventory,{unknown:["herdr-terminal-keep","unsupported-restarter-kind"]});
  const prior = await f.apiControl.restarters(f.site,captureAt);
  const saved = JSON.parse(readFileSync(join(f.site.runDir,run,captureAt.action,captureAt.slot,prior.name),"utf8"));
  expect(saved.inventory.unknown).toEqual(["herdr-terminal-keep","unsupported-restarter-kind"]);
  await setAdmission(f.site.root,run,"closed");
  const result = await f.apiControl.inhibit(f.site,prior,captureAt,f.slotFor("b"));
  expect(result).toEqual({ok:false,reason:"restarter-unknown"});
  expect([f.inventory.entries[0].enabled,f.inventory.entries[0].recovery]).toEqual([true,true]);
});

it("reports an unsupported restarter kind instead of omitting it", async () => {
  const f = restarterFixture();
  Object.assign(f.inventory.entries[0],{kind:"future-kind"});
  const prior = await f.apiControl.restarters(f.site,captureAt);
  const saved = JSON.parse(readFileSync(join(f.site.runDir,run,captureAt.action,captureAt.slot,prior.name),"utf8"));
  expect(saved.inventory.unknown).toContain("unsupported-restarter-kind");
  await setAdmission(f.site.root,run,"closed");
  expect(await f.apiControl.inhibit(f.site,prior,captureAt,f.slotFor("b"))).toEqual({ok:false,reason:"restarter-unknown"});
  expect(f.inventory.entries[0].enabled).toBe(true);
});

it("rejects unexpected fields in a restarter snapshot", async () => {
  const f = restarterFixture();
  f.ports.inventory = async () => ({...structuredClone(f.inventory),unexpected:true});
  await expect(createRestarterControl(f.ports).restarters(f.site,captureAt)).rejects.toThrow();
  expect(readdirSync(join(f.site.runDir,run,captureAt.action,captureAt.slot))).toEqual([]);
});

it("does not seal a snapshot when the core identity changes during capture", async () => {
  const f = restarterFixture();
  let calls = 0;
  f.ports.inventory = async () => {
    calls++;
    const snapshot = structuredClone(f.inventory);
    if (calls > 1) snapshot.core.id = "another-core";
    return snapshot;
  };
  await expect(createRestarterControl(f.ports).restarters(f.site,captureAt)).rejects.toThrow();
  expect(readdirSync(join(f.site.runDir,run,captureAt.action,captureAt.slot))).toEqual([]);
});

it("login and core recovery cannot reopen a writer", async () => {
  const f = restarterFixture();
  const base = f.inventory.entries[0];
  const timer = {...base,id:"timer",kind:"timer" as const,definition:"timer bytes",enabled:false,active:true,pid:null,birth:null};
  (f.inventory.entries as typeof timer[]).push(timer);
  const priorTimers = [timer.enabled,timer.active];
  const prior = await f.apiControl.restarters(f.site, captureAt);
  await setAdmission(f.site.root,run,"closed");
  expect(await f.apiControl.inhibit(f.site,prior,captureAt,f.slotFor("b"))).toEqual({ok:true});
  const writerBirths:string[] = [];
  for (const row of f.inventory.entries) if (row.enabled || row.recovery || row.kind === "timer" && row.active) writerBirths.push(row.id);
  expect(writerBirths).toEqual([]);
  expect(f.inventory.entries.find(row => row.id === "unit")?.pid).toBe(123);
  await setAdmission(f.site.root,run,"services");
  const generation = readPauseGeneration(f.site.root);
  if (generation === null) throw Error("missing generation");
  await grantService(f.site.root,{run,generation,mode:f.saved.mode,label:f.saved.label,definitionSha256:f.saved.definitionSha256});
  expect(await f.apiControl.restoreExternal(f.site,prior,captureAt,generation,false,f.slotFor("c"))).toEqual({ok:true});
  expect([timer.enabled,timer.active]).toEqual(priorTimers);
});

it("proves the exact deploy owner from its private A06 acknowledgment and manager identity", async () => {
  const f = fixture(), site = {...f.site,role:"hub" as const}, deploy = join(site.root,"roam","deploy"), ownerDir = join(deploy,"runs",run);
  mkdirSync(ownerDir,{recursive:true,mode:0o700});
  const launch = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb", route = {socket:join(site.root,"core.sock"),coreId:"core-1"};
  const input = {}, inputSha256 = createHash("sha256").update(canonicalJson({input,route})).digest("hex");
  const active = {version:1,run,launch,phase:"starting",startedAt:1,inputSha256,input,route};
  writeFileSync(join(deploy,"active.json"),JSON.stringify(active),{mode:0o600});
  writeFileSync(join(ownerDir,"owner.json"),JSON.stringify({version:1,run,launch,pid:901,birth:"birth-owner"}),{mode:0o600});
  let pid = 901;
  const uid = process.getuid!();
  const ports = {uid,async birth(_pid:number) { return "birth-owner"; }, async run(argv:readonly string[]) {
    expect(argv).toEqual(["/bin/launchctl","print",`gui/${uid}/com.spider.deploy.${run}`]);
    return {code:0,stdout:Buffer.from(`gui/${uid}/com.spider.deploy.${run} = {\nstate = running\npid = ${pid}\n}`),stderr:Buffer.alloc(0)};
  }};
  expect(await proveDeployOwner(site,run,ports)).toEqual({label:`com.spider.deploy.${run}`,pid:901,birth:"birth-owner",route});
  replaceFixtureFile(join(deploy,"active.json"),JSON.stringify({...active,inputSha256:"f".repeat(64)}));
  await expect(proveDeployOwner(site,run,ports)).rejects.toThrow();
  replaceFixtureFile(join(deploy,"active.json"),JSON.stringify(active));
  pid = 902;
  await expect(proveDeployOwner(site,run,ports)).rejects.toThrow();
});

it("exempts the proved owner, not a lookalike service", async () => {
  const f = restarterFixture();
  const site = {...f.site,role:"hub" as const};
  const ownerLabel = `com.spider.deploy.${run}`;
  f.inventory.owner = {label:ownerLabel,pid:901,birth:"birth-owner"};
  const base = f.inventory.entries[0];
  const owner = {...base,id:"owner",label:ownerLabel,pid:901,birth:"birth-owner"};
  const lookalike = {...base,id:"lookalike",label:`${ownerLabel}-other`,pid:902,birth:"birth-other"};
  (f.inventory.entries as typeof owner[]).push(owner,lookalike);
  const prior = await f.apiControl.restarters(site,captureAt);
  await setAdmission(site.root,run,"closed");
  expect(await f.apiControl.inhibit(site,prior,captureAt,f.slotFor("b"))).toEqual({ok:true});
  expect([owner.enabled,owner.recovery,owner.pid]).toEqual([true,true,901]);
  expect([lookalike.enabled,lookalike.recovery]).toEqual([false,false]);
});

it("holds an unowned terminal before changing any restarter", async () => {
  const f = restarterFixture();
  const unknown = {...f.inventory.entries[0],id:"terminal-unknown",label:"terminal-unknown",kind:"terminal" as const,session:null,owned:false};
  (f.inventory.entries as typeof unknown[]).push(unknown);
  const prior = await f.apiControl.restarters(f.site,captureAt);
  await setAdmission(f.site.root,run,"closed");
  const at = f.slotFor("b");
  expect((await f.apiControl.inhibit(f.site,prior,captureAt,at)).ok).toBe(false);
  expect(f.inventory.entries[0].recovery).toBe(true);
  expect(unknown.recovery).toBe(true);
  const evidence = JSON.parse(readFileSync(join(f.site.runDir,run,at.action,at.slot,"held.json"),"utf8"));
  expect(evidence.terminals).toEqual(["terminal-unknown"]);
});

it.each(["changed", "missing", "queued", "foreign"] as const)("holds %s restarter before effects", async condition => {
  const f = restarterFixture();
  const base = f.inventory.entries[0];
  const other = {...base,id:"other",label:"other.service",queued:condition === "queued"};
  (f.inventory.entries as typeof other[]).push(other);
  const prior = await f.apiControl.restarters(f.site,captureAt);
  if (condition === "changed") other.definition = "changed";
  if (condition === "missing") (f.inventory.entries as typeof other[]).pop();
  if (condition === "foreign") other.owned = false;
  await setAdmission(f.site.root,run,"closed");
  const at = f.slotFor("b");
  expect((await f.apiControl.inhibit(f.site,prior,captureAt,at)).ok).toBe(false);
  expect([base.enabled,base.recovery]).toEqual([true,true]);
  expect(readdirSync(join(f.site.runDir,run,at.action,at.slot))).toEqual([]);
});

it("fresh observation holds if recovery returns after inhibition", async () => {
  const f = restarterFixture();
  const prior = await f.apiControl.restarters(f.site, captureAt);
  await setAdmission(f.site.root,run,"closed");
  expect(await f.apiControl.inhibit(f.site,prior,captureAt,f.slotFor("b"))).toEqual({ok:true});
  const observation = "observe-11111111111141118111111111111111", generation = readPauseGeneration(f.site.root);
  if (generation === null) throw Error("missing generation");
  expect(await f.apiControl.inhibited(f.site,prior,captureAt,generation,f.slotFor("c",observation))).toEqual({ok:true});
  Object.assign(f.inventory.entries[0],{recovery:true});
  expect((await f.apiControl.inhibited(f.site,prior,captureAt,generation,f.slotFor("d",observation))).ok).toBe(false);
});

it("holds if an unknown restarter appears after inhibition", async () => {
  const f = restarterFixture(), prior = await f.apiControl.restarters(f.site,captureAt);
  await setAdmission(f.site.root,run,"closed");
  const generation = readPauseGeneration(f.site.root);
  if (generation === null) throw Error("missing generation");
  expect(await f.apiControl.inhibit(f.site,prior,captureAt,f.slotFor("b"))).toEqual({ok:true});
  f.inventory.unknown = ["later-unknown"];
  const at = f.slotFor("c","observe-11111111111141118111111111111111");
  expect((await f.apiControl.inhibited(f.site,prior,captureAt,generation,at)).ok).toBe(false);
  expect(readdirSync(join(f.site.runDir,run,at.action,at.slot))).toEqual([]);
});

it("does not certify old inhibition for a newer closed generation", async () => {
  const f = restarterFixture();
  const prior = await f.apiControl.restarters(f.site,captureAt);
  await setAdmission(f.site.root,run,"closed");
  const generation = readPauseGeneration(f.site.root);
  if (generation === null) throw Error("missing generation");
  expect(await f.apiControl.inhibit(f.site,prior,captureAt,f.slotFor("b"))).toEqual({ok:true});
  await setAdmission(f.site.root,run,"services");
  await setAdmission(f.site.root,run,"closed");
  const at = f.slotFor("c","observe-11111111111141118111111111111111");
  expect((await f.apiControl.inhibited(f.site,prior,captureAt,generation,at)).ok).toBe(false);
  expect(readdirSync(join(f.site.runDir,run,at.action,at.slot))).toEqual([]);
});

it("holds an inhibited restarter without a service permit and writes nothing", async () => {
  const f = restarterFixture();
  const prior = await f.apiControl.restarters(f.site, captureAt);
  Object.assign(f.inventory.entries[0],{enabled:false,recovery:false});
  await setAdmission(f.site.root, run, "closed");
  await setAdmission(f.site.root, run, "services");
  const generation = readPauseGeneration(f.site.root);
  if (generation === null) throw Error("missing generation");
  const at = f.slotFor("b");
  expect((await f.apiControl.restoreExternal(f.site,prior,captureAt,generation,false,at)).ok).toBe(false);
  expect(f.inventory.entries[0].enabled).toBe(false);
  expect(readdirSync(join(f.site.runDir,run,at.action,at.slot))).toEqual([]);
});

it("does not restore a restarter with a permit for another definition", async () => {
  const f = restarterFixture(), prior = await f.apiControl.restarters(f.site,captureAt);
  Object.assign(f.inventory.entries[0],{enabled:false,recovery:false});
  await setAdmission(f.site.root,run,"closed"); await setAdmission(f.site.root,run,"services");
  const generation = readPauseGeneration(f.site.root);
  if (generation === null) throw Error("missing generation");
  await grantService(f.site.root,{run,generation,mode:f.saved.mode,label:f.saved.label,definitionSha256:"f".repeat(64)});
  const at = f.slotFor("b");
  expect((await f.apiControl.restoreExternal(f.site,prior,captureAt,generation,false,at)).ok).toBe(false);
  expect(f.inventory.entries[0].enabled).toBe(false);
  expect(readdirSync(join(f.site.runDir,run,at.action,at.slot))).toEqual([]);
});

it("restores a restarter only for a matching restricted service permit", async () => {
  const f = restarterFixture();
  const prior = await f.apiControl.restarters(f.site, captureAt);
  Object.assign(f.inventory.entries[0],{enabled:false,recovery:false});
  await setAdmission(f.site.root, run, "closed");
  await setAdmission(f.site.root, run, "services");
  const generation = readPauseGeneration(f.site.root);
  if (generation === null) throw Error("missing generation");
  await grantService(f.site.root,{run,generation,mode:f.saved.mode,label:f.saved.label,definitionSha256:f.saved.definitionSha256});
  expect(await f.apiControl.restoreExternal(f.site,prior,captureAt,generation,false,f.slotFor("b"))).toEqual({ok:true});
  expect(f.inventory.entries[0].enabled).toBe(true);
  expect(f.inventory.entries[0].recovery).toBe(true);
});

it.each(["invalid", "wrong-run", "stale", "normal", "closed"] as const)("holds restoration for %s admission", async condition => {
  const f = restarterFixture();
  const prior = await f.apiControl.restarters(f.site, captureAt);
  Object.assign(f.inventory.entries[0],{enabled:false,recovery:false});
  const owner = condition === "wrong-run" ? "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb" : run;
  await setAdmission(f.site.root,owner,"closed");
  if (condition !== "closed") await setAdmission(f.site.root,owner,condition === "normal" ? "normal" : "services");
  const generation = readPauseGeneration(f.site.root);
  if (generation === null) throw Error("missing generation");
  if (condition === "invalid") replaceFixtureFile(join(f.site.root,"roam","deploy-admission.json"),"invalid");
  const permit = vi.spyOn(admission,"hasServicePermit").mockResolvedValue(true);
  onTestFinished(() => permit.mockRestore());
  const at = f.slotFor("b");
  expect((await f.apiControl.restoreExternal(f.site,prior,captureAt,condition === "stale" ? generation+1 : generation,false,at)).ok).toBe(false);
  expect(f.inventory.entries[0].enabled).toBe(false);
  expect(readdirSync(join(f.site.runDir,run,at.action,at.slot))).toEqual([]);
});

it.each(["services", "roster", "normal", "newer-pause", "unverified", "no-session"] as const)("terminal recovery follows the %s fence", async condition => {
  const f = restarterFixture();
  const session = "cccccccc-cccc-4ccc-8ccc-cccccccccccc";
  Object.assign(f.inventory.entries[0],{id:"terminal-1",label:"terminal-1",kind:"terminal",session:condition === "no-session" ? null : session});
  const prior = await f.apiControl.restarters(f.site,captureAt);
  Object.assign(f.inventory.entries[0],{enabled:false,recovery:false});
  await setAdmission(f.site.root,run,"closed");
  const generation = readPauseGeneration(f.site.root);
  if (generation === null) throw Error("missing generation");
  await setAdmission(f.site.root,run,condition === "services" ? "services" : condition === "roster" ? "roster" : "normal");
  if (condition === "newer-pause") {
    await setAdmission(f.site.root,run,"closed");
    await setAdmission(f.site.root,run,"normal");
  }
  const at = f.slotFor("b");
  const result = await f.apiControl.restoreExternal(f.site,prior,captureAt,generation,condition !== "unverified",at);
  const restored = condition === "normal" || condition === "no-session";
  expect(result.ok).toBe(restored);
  expect(f.inventory.entries[0].recovery).toBe(restored);
  if (!restored) expect(readdirSync(join(f.site.runDir,run,at.action,at.slot))).toEqual([]);
});

it("restores the prior state of every known terminal without session membership", async () => {
  const f = restarterFixture(), first = f.inventory.entries[0];
  Object.assign(first,{id:"terminal-1",label:"terminal-1",kind:"terminal",session:null});
  const second = {...first,id:"terminal-2",label:"terminal-2",enabled:false,recovery:false};
  (f.inventory.entries as typeof second[]).push(second);
  const prior = await f.apiControl.restarters(f.site,captureAt);
  await setAdmission(f.site.root,run,"closed");
  const generation = readPauseGeneration(f.site.root);
  if (generation === null) throw Error("missing generation");
  expect(await f.apiControl.inhibit(f.site,prior,captureAt,f.slotFor("b"))).toEqual({ok:true});
  await setAdmission(f.site.root,run,"normal");
  expect(await f.apiControl.restoreExternal(f.site,prior,captureAt,generation,true,f.slotFor("c"))).toEqual({ok:true});
  expect([first.enabled,first.recovery,second.enabled,second.recovery]).toEqual([true,true,false,false]);
});

it("does not restore terminal recovery on an unenrolled site", async () => {
  const f = restarterFixture();
  const session = "cccccccc-cccc-4ccc-8ccc-cccccccccccc";
  Object.assign(f.inventory.entries[0],{id:"terminal-1",label:"terminal-1",kind:"terminal",session});
  const prior = await f.apiControl.restarters(f.site,captureAt);
  Object.assign(f.inventory.entries[0],{enabled:false,recovery:false});
  unlinkSync(join(f.site.root,"roam","config.json"));
  const at = f.slotFor("b");
  expect((await f.apiControl.restoreExternal(f.site,prior,captureAt,0,true,at)).ok).toBe(false);
  expect(f.inventory.entries[0].recovery).toBe(false);
  expect(readdirSync(join(f.site.runDir,run,at.action,at.slot))).toEqual([]);
});

it("reads the restricted run and generation without changing files", async () => {
  const f = fixture();
  await setAdmission(f.site.root, run, "closed");
  await setAdmission(f.site.root, run, "services");
  const generation = readPauseGeneration(f.site.root);
  const before = readdirSync(join(f.site.root, "roam")).sort();
  expect(await readAdmission(f.site.root)).toEqual({state:"valid", mode:"services", run, generation});
  expect(readdirSync(join(f.site.root, "roam")).sort()).toEqual(before);
});

it("reports corrupt admission state as invalid", async () => {
  const f = fixture();
  writeFileSync(join(f.site.root, "roam", "deploy-admission.json"), "not-json", {mode:0o600});
  expect((await readAdmission(f.site.root)).state).toBe("invalid");
});

it("reports admission bound to an old generation as invalid", async () => {
  const f = fixture();
  await setAdmission(f.site.root, run, "closed");
  await setAdmission(f.site.root, run, "services");
  replaceFixtureFile(join(f.site.root, "roam", "maintenance-generation.json"), JSON.stringify({version:1, generation:10}));
  expect((await readAdmission(f.site.root)).state).toBe("invalid");
});

it("reads only a permit matching the current run, generation and label", async () => {
  const f = fixture();
  await setAdmission(f.site.root, run, "closed");
  await setAdmission(f.site.root, run, "services");
  const generation = readPauseGeneration(f.site.root);
  if (generation === null) throw Error("missing generation");
  expect(await hasServicePermit(f.site.root, run, generation, f.saved.label)).toBe(false);
  await grantService(f.site.root, {run, generation, mode:f.saved.mode, label:f.saved.label, definitionSha256:f.saved.definitionSha256});
  expect(await hasServicePermit(f.site.root, run, generation, f.saved.label)).toBe(true);
  expect(await hasServicePermit(f.site.root, "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb", generation, f.saved.label)).toBe(false);
  expect(await hasServicePermit(f.site.root, run, generation + 1, f.saved.label)).toBe(false);
  expect(await hasServicePermit(f.site.root, run, generation, "other.service")).toBe(false);
});

it("does not start a service without its restricted-generation permit", async () => {
  const f = fixture();
  await setAdmission(f.site.root, run, "closed");
  await setAdmission(f.site.root, run, "services");
  expect((await f.api.restoreJobs(f.site.root, [f.saved])).ok).toBe(false);
  expect(f.isStarted()).toBe(false);
});

it("does not start a service whose permit names a different definition", async () => {
  const f = fixture();
  await setAdmission(f.site.root, run, "closed");
  await setAdmission(f.site.root, run, "services");
  const generation = readPauseGeneration(f.site.root);
  if (generation === null) throw Error("missing generation");
  await grantService(f.site.root, {run, generation, mode:f.saved.mode, label:f.saved.label, definitionSha256:"f".repeat(64)});
  expect((await f.api.restoreJobs(f.site.root, [f.saved])).ok).toBe(false);
  expect(f.isStarted()).toBe(false);
});

it("does not start if its service permit becomes unreadable after admission", async () => {
  const f = fixture();
  await setAdmission(f.site.root, run, "closed");
  await setAdmission(f.site.root, run, "services");
  const generation = readPauseGeneration(f.site.root);
  if (generation === null) throw Error("missing generation");
  await grantService(f.site.root, {run, generation, mode:f.saved.mode, label:f.saved.label, definitionSha256:f.saved.definitionSha256});
  const spy = vi.spyOn(admission, "readServicePermit").mockReturnValue(null);
  onTestFinished(() => spy.mockRestore());
  expect((await f.api.restoreJobs(f.site.root, [f.saved])).ok).toBe(false);
  expect(f.isStarted()).toBe(false);
});

it("starts the saved service when its restricted permit matches", async () => {
  const f = fixture();
  await setAdmission(f.site.root, run, "closed");
  await setAdmission(f.site.root, run, "services");
  const generation = readPauseGeneration(f.site.root);
  if (generation === null) throw Error("missing generation");
  await grantService(f.site.root, {run, generation, mode:f.saved.mode, label:f.saved.label, definitionSha256:f.saved.definitionSha256});
  expect(await f.api.restoreJobs(f.site.root, [f.saved])).toEqual({ok:true});
  expect(f.isStarted()).toBe(true);
});

it("restores a saved service after ordinary maintenance follows a finished deploy", async () => {
  const f = fixture(), root = f.site.root, other = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
  await setAdmission(root, run, "closed");
  await setAdmission(root, run, "normal");
  expect(await readAdmission(root)).toEqual({state:"valid", mode:"normal", run, generation:1});
  await beginPause(root, other);
  expect((await readAdmission(root)).state).toBe("invalid");
  await endPause(root, other);
  expect.soft(await readAdmission(root)).toEqual({state:"valid", mode:"normal", run, generation:2});
  expect.soft(await f.api.restoreJobs(root, [f.saved])).toEqual({ok:true});
  expect(f.isStarted()).toBe(true);
});
