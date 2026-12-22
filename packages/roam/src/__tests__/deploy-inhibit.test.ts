import { piSessionId } from "./deploy-session-fixture";
import { spawnSync } from "node:child_process";
import { setTimeout as delay } from "node:timers/promises";
import { createHash, randomUUID } from "node:crypto";
import nodeFs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { chmodSync, linkSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { expect, it, onTestFinished, vi } from "vitest";
import { claimIdLock } from "@spider/herdr/sessions/id-lock";
import { createProcessPresence } from "@spider/herdr/sessions/presence";
import { hubServiceLabel } from "../launchd";
import { createTerminalRegistry } from "@spider/herdr/sessions/registry";
import type { Owner } from "@spider/herdr/contracts";
import * as local from "../relocate/local";
import * as admission from "../deploy-admission";
import { scratchDbPath } from "@spider/db-core/testutil";
import { deployFakes } from "./deploy-fakes";
import { grantService, hasServicePermit, readAdmission, revokePermits, setAdmission } from "../deploy-admission";
import { beginPause, endPause, readPauseGeneration } from "../maintenance";
import { createDeployManagerPorts, createManagerJobs, type Job } from "../maintenance-jobs";
import { renderSupervisorUnit } from "../systemd";
import { canonicalJson, type Artifact, type Stage } from "../deploy-wire";
import { pinnedPanes, requireMigrationRestarters, callPinnedCore, createCoreProbe, createCrontabRestarter, createPinnedTerminalKeepClient, createPlatformRestarterPorts, createRestarterControl, createServiceRestarter, createSystemdTimerRestarter, createTerminalKeepRestarter, inspectCrontab, inspectManagerRestarters, parseCoreLockDescriptors, proveCoreDirectory, proveDeployOwner, syncTerminalKeep, terminalRestarters, type RestarterInventory, type RestarterPorts } from "../deploy-inhibit";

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
    const running = {active:row.active,pid:row.pid,birth:row.birth};
    Object.assign(row,prior);
    if (row.kind === "timer") { Object.assign(row,running); row.recovery = row.enabled || row.active; }
  }};
  const slotFor = (action:string, selectedSlot = "act"):Stage["manifest"]["from"] => {
    const at = {run,action:action.repeat(64),slot:selectedSlot};
    mkdirSync(join(site.runDir,run,at.action,at.slot), {recursive:true, mode:0o700});
    return at;
  };
  return {...f, site, inventory, ports, slotFor, apiControl:createRestarterControl(ports)};
}


async function inhibitFixture(f:ReturnType<typeof restarterFixture>, prior:Artifact, source:Stage["manifest"]["from"]) {
  const result = await f.apiControl.inhibit(f.site,prior,captureAt,source,"migration");
  expect(result.check).toEqual({ok:true});
  if (!result.journal) throw Error("missing journal");
  return {artifact:result.journal,from:source};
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

it.each(["linux","darwin"] as const)("preserves %s service activation without starting it", async platform => {
  const f = fixture(), directory = join(f.site.root,"units");
  const label = platform === "linux" ? f.saved.label : "com.synthetic.hub";
  const definition = platform === "linux" ? f.definition : "<plist><dict><key>KeepAlive</key><false/></dict></plist>\n";
  if (platform === "darwin") writeFileSync(join(directory,`${label}.plist`),definition,{mode:0o600});
  const job:Job = {...f.saved,mode:platform === "linux" ? "supervisor" : "hub",label,definitionSha256:createHash("sha256").update(definition).digest("hex"),active:false,pid:null,birth:null};
  let enabled = true, effects = 0;
  const manager = {platform,uid:process.getuid!(),directory,async run(argv:readonly string[]) {
    const ok = (out:string) => ({code:0,stdout:Buffer.from(out),stderr:Buffer.alloc(0)});
    if (platform === "linux" && argv[0] === "/usr/bin/systemctl" && argv[1] === "--user" && argv[2] === "show" && argv[3] === label)
      return ok(`Id=${label}\nUnitFileState=${enabled ? "enabled" : "disabled"}\nLoadState=loaded\nActiveState=inactive\nMainPID=0\nJob=\nRestart=no\n`);
    if (platform === "darwin" && argv[0] === "/bin/launchctl" && argv[1] === "print-disabled") return ok(`disabled services = {\n"${label}" => ${enabled ? "enabled" : "disabled"}\n}\n`);
    if (platform === "darwin" && argv[0] === "/bin/launchctl" && argv[1] === "print") return {code:113,stdout:Buffer.alloc(0),stderr:Buffer.from("could not find service\n")};
    const target = platform === "linux" ? label : `gui/${process.getuid!()}/${label}`;
    if (argv[0] === (platform === "linux" ? "/usr/bin/systemctl" : "/bin/launchctl") && argv[platform === "linux" ? 3 : 2] === target) {
      const op = argv[platform === "linux" ? 2 : 1];
      if (op === "enable" || op === "disable") {effects++; enabled = op === "enable"; return ok("");}
    }
    throw Error("unexpected manager request");
  }};
  const backend = createServiceRestarter(f.site.root,manager,async () => [job]);
  const [prior] = await backend.capture();
  await backend.inhibit(prior);
  expect((await backend.capture())[0]).toMatchObject({enabled:false,active:false,masked:false});
  await expect(backend.restore({...prior,enabled:"yes"} as unknown as typeof prior)).rejects.toThrow();
  expect((await backend.capture())[0].enabled).toBe(false);
  await backend.restore(prior);
  expect((await backend.capture())[0]).toMatchObject({enabled:true,active:false,masked:false});
  expect(effects).toBe(2);
});

it.each(["enabled-active","disabled-active","masked-active","recovery"] as const)("keeps systemd %s state fail-closed", async state => {
  const f = fixture(), directory = join(f.site.root,"units"), job = f.saved;
  let unit = state === "enabled-active" || state === "recovery" ? "enabled" : state === "masked-active" ? "masked" : "disabled", effects = 0;
  const manager = {platform:"linux" as const,uid:process.getuid!(),directory,async run(argv:readonly string[]) {
    if (argv[0] !== "/usr/bin/systemctl" || argv[1] !== "--user") throw Error("unexpected manager request");
    if (argv[2] === "show" && argv[3] === job.label) return {code:0,stdout:Buffer.from(`Id=${job.label}\nUnitFileState=${unit}\nLoadState=${unit === "masked" ? "masked" : "loaded"}\nActiveState=active\nMainPID=123\nJob=\nRestart=${state === "recovery" ? "always" : "no"}\n`),stderr:Buffer.alloc(0)};
    if ((argv[2] === "enable" || argv[2] === "disable") && argv[3] === job.label) {effects++; unit = argv[2] === "enable" ? "enabled" : "disabled"; return {code:0,stdout:Buffer.alloc(0),stderr:Buffer.alloc(0)};}
    throw Error("unexpected effect");
  }};
  const backend = createServiceRestarter(f.site.root,manager,async () => [job]), [prior] = await backend.capture();
  await expect(backend.inhibit({...prior,kind:"watchdog"})).rejects.toThrow();
  if (state === "recovery") {
    await expect(backend.inhibit(prior)).rejects.toThrow();
    expect(effects).toBe(0);
    return;
  }
  await backend.inhibit(prior);
  expect((await backend.capture())[0]).toMatchObject({enabled:false,masked:state === "masked-active",active:true,pid:123,birth:"linux:111"});
  await backend.restore(prior);
  expect((await backend.capture())[0]).toMatchObject({enabled:state === "enabled-active",masked:state === "masked-active",active:true,pid:123,birth:"linux:111"});
  expect(effects).toBe(state === "enabled-active" ? 2 : 0);
});

it.each([true,false])("restores a timer schedule with prior enabled=%s without starting it", async enabledBefore => {
  const f = fixture(), directory = join(f.site.root,"units"), label = "fixture.timer", service = "fixture.service", path = join(directory,label);
  const definition = "[Unit]\nDescription=Fixture\n[Timer]\nOnCalendar=hourly\nPersistent=true\nUnit=fixture.service\n[Install]\nWantedBy=timers.target\n";
  writeFileSync(path,definition,{mode:0o600});
  let enabled = enabledBefore, active = true;
  const actions:string[] = [];
  const manager = {platform:"linux" as const,uid:process.getuid!(),directory,async run(argv:readonly string[]) {
    if (argv[0] !== "/usr/bin/systemctl" || argv[1] !== "--user" || argv[3] !== label) throw Error("unexpected manager request");
    if (argv[2] === "show") return {code:0,stdout:Buffer.from(`Id=${label}\nUnitFileState=${enabled ? "enabled" : "disabled"}\nLoadState=loaded\nActiveState=${active ? "active" : "inactive"}\nFragmentPath=${path}\nDropInPaths=\nNeedDaemonReload=no\nTransient=no\nJob=\nUnit=${service}\n`),stderr:Buffer.alloc(0)};
    if (["enable","disable","stop"].includes(argv[2])) {
      actions.push(argv[2]);
      if (argv[2] === "enable") enabled = true;
      if (argv[2] === "disable") enabled = false;
      if (argv[2] === "stop") active = false;
      return {code:0,stdout:Buffer.alloc(0),stderr:Buffer.alloc(0)};
    }
    throw Error("unexpected timer effect");
  }};
  const backend = createSystemdTimerRestarter(manager,{label,service,path}), prior = await backend.capture();
  expect(prior.definition).toBe(definition);
  await backend.inhibit(prior);
  expect([enabled,active]).toEqual([false,false]);
  await backend.restore(prior);
  expect([enabled,active]).toEqual([enabledBefore,false]);
  expect((await backend.capture()).definition).toBe(definition);
  expect(actions).toEqual(enabledBefore ? ["disable","stop","enable"] : ["stop"]);
});

it("preserves a masked timer and refuses unknown kinds or changed schedules", async () => {
  const f = fixture(), directory = join(f.site.root,"units"), label = "fixture.timer", service = "fixture.service", path = join(directory,label);
  writeFileSync(path,"[Timer]\nOnCalendar=daily\n",{mode:0o600});
  let effects = 0, replace = false;
  const manager = {platform:"linux" as const,uid:process.getuid!(),directory,async run(argv:readonly string[]) {
    if (argv[0] !== "/usr/bin/systemctl" || argv[2] !== "show" || argv[3] !== label) {effects++; throw Error("unexpected effect");}
    if (replace) replaceFixtureFile(path,"[Timer]\nOnCalendar=daily\n");
    return {code:0,stdout:Buffer.from(`Id=${label}\nUnitFileState=masked\nLoadState=masked\nActiveState=inactive\nFragmentPath=${path}\nDropInPaths=\nNeedDaemonReload=no\nTransient=no\nJob=\nUnit=${service}\n`),stderr:Buffer.alloc(0)};
  }};
  const backend = createSystemdTimerRestarter(manager,{label,service,path});
  chmodSync(directory,0o777);
  await expect(backend.capture()).rejects.toThrow();
  chmodSync(directory,0o700);
  const prior = await backend.capture();
  expect(prior).toMatchObject({enabled:false,masked:true,active:false});
  await expect(backend.inhibit({...prior,kind:"watchdog"})).rejects.toThrow();
  await backend.inhibit(prior);
  await backend.restore(prior);
  replace = true;
  await expect(backend.capture()).rejects.toThrow();
  replace = false;
  replaceFixtureFile(path,"[Timer]\nOnCalendar=hourly\n");
  await expect(backend.restore(prior)).rejects.toThrow();
  expect(effects).toBe(0);
});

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

it("preserves exact crontab bytes without starting scheduled work", async () => {
  const original = "# heading\nMAILTO=fixture\n*/5 * * * * /fixture/task --flag\n@reboot /fixture/other\n";
  let content:string|null = original;
  const manager = {platform:"linux" as const,uid:process.getuid!(),directory:"/synthetic",async run(argv:readonly string[],input?:Buffer) {
    if (argv.join(" ") === "/usr/bin/crontab -l" && input === undefined) return content === null
      ? {code:1,stdout:Buffer.alloc(0),stderr:Buffer.from("crontab: no crontab for fixture\n")}
      : {code:0,stdout:Buffer.from(content),stderr:Buffer.alloc(0)};
    if (argv.join(" ") === "/usr/bin/crontab -r" && input === undefined) {content = null; return {code:0,stdout:Buffer.alloc(0),stderr:Buffer.alloc(0)};}
    if (argv.join(" ") === "/usr/bin/crontab -" && input !== undefined) {content = input.toString("utf8"); return {code:0,stdout:Buffer.alloc(0),stderr:Buffer.alloc(0)};}
    throw Error("unexpected manager request");
  }};
  const backend = createCrontabRestarter(manager), prior = await backend.capture();
  expect(prior).toEqual({kind:"present",content:original});
  await backend.inhibit(prior);
  expect(await backend.capture()).toEqual({kind:"absent"});
  await backend.restore(prior);
  expect(await backend.capture()).toEqual({kind:"present",content:original});
});

it("holds malformed or changed crontabs before an effect", async () => {
  let content = "* * * * * /fixture/task\n", available = true, writes = 0;
  const manager = {platform:"linux" as const,uid:process.getuid!(),directory:"/synthetic",async run(argv:readonly string[]) {
    if (argv.join(" ") !== "/usr/bin/crontab -l") { writes++; throw Error("unexpected write"); }
    return available ? {code:0,stdout:Buffer.from(content),stderr:Buffer.alloc(0)} : {code:1,stdout:Buffer.alloc(0),stderr:Buffer.from("permission denied")};
  }};
  const backend = createCrontabRestarter(manager), prior = await backend.capture();
  await expect(backend.inhibit({kind:"future"} as never)).rejects.toThrow();
  await expect(backend.restore({kind:"present",content:"bad\0value"})).rejects.toThrow();
  content = "* * * * * /fixture/other\n";
  await expect(backend.inhibit(prior)).rejects.toThrow();
  await expect(backend.restore(prior)).rejects.toThrow();
  available = false;
  await expect(backend.capture()).rejects.toThrow();
  expect(writes).toBe(0);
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

it("accepts Herdr's own core file modes inside the private state directory", async () => {
  const f = fixture(), state = join(f.site.root,"core-state"), lock = join(state,"core.lock"), identity = join(state,"core.json"), route = {socket:join(f.site.root,"core.sock"),coreId:"core-1"};
  mkdirSync(state,{mode:0o700});
  writeFileSync(lock,route.socket);writeFileSync(identity,JSON.stringify({id:route.coreId,name:"synthetic"}));
  const stat = lstatSync(lock,{bigint:true});
  const ports = {async status() {return {core:{id:route.coreId},pid:123};},async birth() {return "birth-core";},
    async descriptors() {return [{path:lock,dev:stat.dev,ino:stat.ino}];}};
  for (const mode of [0o644,0o664]) {
    chmodSync(lock,mode);chmodSync(identity,mode);
    expect(await proveCoreDirectory(route,ports)).toBe(state);
  }
  chmodSync(identity,0o4644);
  await expect(proveCoreDirectory(route,ports)).rejects.toThrow();
  chmodSync(identity,0o644);chmodSync(lock,0o2644);
  await expect(proveCoreDirectory(route,ports)).rejects.toThrow("core-unverified");
  chmodSync(lock,0o644);chmodSync(state,0o755);
  await expect(proveCoreDirectory(route,ports)).rejects.toThrow();
  chmodSync(state,0o700);linkSync(identity,join(f.site.root,"core-copy.json"));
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

it("uses only the pinned synthetic core and its proven terminal registry", async () => {
  const root = mkdtempSync(join(tmpdir(),"core-")), state = join(root,"state"), socket = join(root,"s"), lock = join(state,"core.lock");
  mkdirSync(state,{mode:0o700});
  writeFileSync(lock,socket,{mode:0o600});
  writeFileSync(join(state,"core.json"),JSON.stringify({id:"core-1"}),{mode:0o600});
  const terminal = {address:"t1",pid:123,labels:{},state:"live",keep:true,created_ms:10,identity:"terminal",argv:["/bin/zsh"],cwd:"/home/fixture"};
  const registry = join(state,"terminals.json");
  const registryText = () => JSON.stringify({next_id:2,terminals:{"1":terminal}});
  writeFileSync(registry,registryText(),{mode:0o600});
  const stat = lstatSync(lock,{bigint:true});
  let core = "core-1", effects = 0;
  const server = createServer(connection => {
    let buffer = "";
    connection.on("data",data => {
      buffer += data.toString();
      for (let at = buffer.indexOf("\n"); at >= 0; at = buffer.indexOf("\n")) {
        const line = buffer.slice(0,at); buffer = buffer.slice(at+1);
        const request = JSON.parse(line) as {id:number;method:string;params:{terminal?:string;keep?:boolean}};
        let result:unknown;
        if (request.method === "hello") result = {generation:1,core:{id:core},framed:false,methods:["events.subscribe","server.status","terminal.keep"]};
        else if (request.method === "server.status") result = {core:{id:core},pid:123};
        else if (request.method === "events.subscribe") result = {seq:1,channel:null,terminals:[terminal]};
        else if (request.method === "terminal.keep" && request.params.terminal === "t1" && typeof request.params.keep === "boolean") {
          effects++; terminal.keep = request.params.keep; replaceFixtureFile(registry,registryText()); result = {};
        } else throw Error("unexpected request");
        connection.write(JSON.stringify({jsonrpc:"2.0",id:request.id,result})+"\n");
      }
    });
  });
  onTestFinished(async () => { if (server.listening) await new Promise<void>(resolve => server.close(() => resolve())); rmSync(root,{recursive:true,force:true}); });
  await new Promise<void>((resolve,reject) => {server.once("error",reject); server.listen(socket,resolve);});
  const uid = process.getuid!(), manager = {platform:"darwin" as const,uid,directory:root,async run(argv:readonly string[]) {
    let output:string;
    if (argv[0] === "/bin/ps" && argv[4] === "uid=") output = `${uid}\n`;
    else if (argv[0] === "/bin/ps" && argv[4] === "lstart=") output = "Mon Jan  1 01:02:03 2024\n";
    else if (argv[0] === "/usr/sbin/lsof") output = `p123\0\nf10\0D0x${stat.dev.toString(16)}\0i${stat.ino}\0n${lock}\0\n`;
    else throw Error("unexpected probe");
    return {code:0,stdout:Buffer.from(output),stderr:Buffer.alloc(0)};
  }};
  const route = {socket,coreId:"core-1"}, binding = {session:null,address:"t1",core:"core-1",createdAt:10,pid:123,birth:"posix:Mon Jan  1 01:02:03 2024"};
  const backend = createTerminalKeepRestarter(route.coreId,[binding],createPinnedTerminalKeepClient(route,manager));
  const [prior] = await backend.capture();
  core = "other-core";
  await expect(backend.inhibit(prior)).rejects.toThrow();
  expect(effects).toBe(0);
  core = "core-1";
  await backend.inhibit(prior);
  expect(terminal.keep).toBe(false);
  await backend.restore(prior);
  expect([terminal.keep,effects]).toEqual([true,2]);
});

it("preserves a terminal keep bit without replacing or starting the pane", async () => {
  const session = piSessionId();
  const terminal = {address:"t1",pid:123,labels:{"spider.session":session},state:"live",keep:true,created_ms:10,identity:"terminal",argv:["/bin/zsh"],cwd:"/home/fixture"};
  const binding = {session,address:"t1",core:"core-1",createdAt:10,pid:123,birth:"birth-123"};
  const client = {async snapshot() {return {seq:1,channel:null,terminals:[structuredClone(terminal)]};},async setKeep(address:string,keep:boolean) {
    if (address !== "t1") throw Error("unexpected terminal");
    terminal.keep = keep;
  },async sync(address:string,createdAt:number,keep:boolean) {
    if (address !== "t1" || createdAt !== 10 || terminal.keep !== keep) throw Error("registry drift");
  }};
  const backend = createTerminalKeepRestarter("core-1",[binding],client), [prior] = await backend.capture();
  await backend.inhibit(prior);
  expect(terminal.keep).toBe(false);
  expect(terminal.pid).toBe(123);
  await backend.restore(prior);
  expect(terminal.keep).toBe(true);
  expect(terminal.pid).toBe(123);
});

it("holds terminal drift and a lost keep reply without a second effect", async () => {
  const terminal = {address:"t1",pid:123,labels:{},state:"live",keep:true,created_ms:10,identity:"terminal",argv:["/bin/zsh"],cwd:"/home/fixture"};
  const binding = {session:null,address:"t1",core:"core-1",createdAt:10,pid:123,birth:"birth-123"};
  let calls = 0;
  const client = {async snapshot() {return {seq:1,channel:null,terminals:[structuredClone(terminal)]};},async setKeep(_address:string,keep:boolean) {
    calls++; terminal.keep = keep; throw Error("reply lost");
  },async sync() {throw Error("unexpected sync");}};
  const backend = createTerminalKeepRestarter("core-1",[binding],client), [prior] = await backend.capture();
  await expect(backend.inhibit({...prior,kind:"watchdog"})).rejects.toThrow();
  terminal.created_ms = 11;
  await expect(backend.inhibit(prior)).rejects.toThrow();
  terminal.created_ms = 10;
  expect(calls).toBe(0);
  await expect(backend.inhibit(prior)).rejects.toThrow();
  expect([calls,terminal.keep]).toEqual([1,false]);
});

it("flushes the verified terminal registry and its directory", () => {
  const f = fixture(), state = join(f.site.root,"core-state"), file = join(state,"terminals.json");
  mkdirSync(state,{mode:0o700});
  writeFileSync(file,JSON.stringify({next_id:2,terminals:{"1":{address:"t1",created_ms:10,keep:false}}}),{mode:0o600});
  const flushed:string[] = [], original = nodeFs.fsyncSync;
  const spy = vi.spyOn(nodeFs,"fsyncSync").mockImplementation(fd => {
    const stat = nodeFs.fstatSync(fd);
    flushed.push(stat.isDirectory() ? "directory" : stat.isFile() ? "file" : "other");
    original(fd);
  });
  syncBuiltinESMExports();
  onTestFinished(() => { spy.mockRestore(); syncBuiltinESMExports(); });
  syncTerminalKeep(state,"t1",10,false);
  expect(flushed).toContain("file");
  expect(flushed).toContain("directory");
});

it("classifies a kept terminal from a proved identity binding", () => {
  const session = piSessionId();
  const terminal = (address:string,pid:number,labels:Record<string,string>) => ({address,pid,labels,state:"live",keep:true,created_ms:10,identity:"terminal",argv:["/bin/zsh"],cwd:"/home/fixture"});
  const rows = terminalRestarters("core-1",{seq:5,channel:null,terminals:[terminal("t1",123,{"spider.session":session}),terminal("t1b",456,{}),terminal("t3",789,{})]},
    [{session,address:"t1",core:"core-1",createdAt:10,pid:123,birth:"birth-123"},{session:null,address:"t3",core:"core-1",createdAt:10,pid:789,birth:"birth-789"}]);
  expect(rows.map(row => ({id:row.id,owned:row.owned,session:row.session,recovery:row.recovery}))).toEqual([
    {id:"t1",owned:true,session,recovery:true},
    {id:"t1b",owned:false,session:null,recovery:true},
    {id:"t3",owned:true,session:null,recovery:true},
  ]);
});

it("accepts an alphanumeric address in a proved terminal binding", () => {
  const terminal = {address:"t1b",pid:456,labels:{},state:"live",keep:true,created_ms:10,identity:"terminal",argv:["/bin/zsh"],cwd:"/home/fixture"};
  const rows = terminalRestarters("core-1",{seq:5,channel:null,terminals:[terminal]},
    [{session:null,address:"t1b",core:"core-1",createdAt:10,pid:456,birth:"birth-456"}]);
  expect(rows).toMatchObject([{id:"t1b",owned:true,pid:456,birth:"birth-456"}]);
});

it("reads closed admission during an active deploy pause", async () => {
  const f = fixture();
  await beginPause(f.site.root,run);
  expect((await readAdmission(f.site.root)).state).toBe("invalid");
  await setAdmission(f.site.root,run,"closed");
  expect(await readAdmission(f.site.root)).toMatchObject({state:"valid",mode:"closed",run});
});

it("saves the exact snapshot in the producing action slot", async () => {
  const f = restarterFixture();
  const ref = await f.apiControl.restarters(f.site, captureAt,"migration");
  expect(ref.name).toBe("external.json");
  const bytes = readFileSync(join(f.site.runDir,run,captureAt.action,captureAt.slot,ref.name));
  expect(ref.bytes).toBe(bytes.length);
  expect(ref.sha256).toBe(createHash("sha256").update(bytes).digest("hex"));
  expect(JSON.parse(bytes.toString()).inventory.entries[0].definition).toBe(f.definition);
});

it("keeps the production adapter fenced when terminal and other backends are missing", async () => {
  const f = restarterFixture(), route = {socket:join(f.site.root,"core.sock"),coreId:"core-1"};
  const ports = createPlatformRestarterPorts(f.site,route,{manager:f.manager,async boot() {return "boot-1";}});
  const control = createRestarterControl(ports), prior = await control.restarters(f.site,captureAt,"migration");
  const saved = JSON.parse(readFileSync(join(f.site.runDir,run,captureAt.action,captureAt.slot,prior.name),"utf8"));
  expect(saved.inventory.entries).toHaveLength(1);
  expect(saved.inventory.entries[0]).toMatchObject({label:f.saved.label,enabled:true,active:false,recovery:true});
  expect(saved.inventory.unknown).toContain("herdr-terminal-keep");
  expect(saved.inventory.unknown).toContain("core-unverified");
  expect(saved.inventory.unknown).toContain("other-restarter-kinds");
  await setAdmission(f.site.root,run,"closed");
  expect(await control.inhibit(f.site,prior,captureAt,f.slotFor("b"),"migration")).toEqual({strictness:"migration",check:{ok:false,reason:"restarter-unknown"},journal:null});
});

it("reports unsupported restarters and holds before any effect", async () => {
  const f = restarterFixture();
  Object.assign(f.inventory,{unknown:["herdr-terminal-keep","unsupported-restarter-kind"]});
  const prior = await f.apiControl.restarters(f.site,captureAt,"migration");
  const saved = JSON.parse(readFileSync(join(f.site.runDir,run,captureAt.action,captureAt.slot,prior.name),"utf8"));
  expect(saved.inventory.unknown).toEqual(["herdr-terminal-keep","unsupported-restarter-kind"]);
  await setAdmission(f.site.root,run,"closed");
  const result = await f.apiControl.inhibit(f.site,prior,captureAt,f.slotFor("b"),"migration");
  expect(result).toEqual({strictness:"migration",check:{ok:false,reason:"restarter-unknown"},journal:null});
  expect([f.inventory.entries[0].enabled,f.inventory.entries[0].recovery]).toEqual([true,true]);
});

it("reports an unsupported restarter kind instead of omitting it", async () => {
  const f = restarterFixture();
  Object.assign(f.inventory.entries[0],{kind:"future-kind"});
  const prior = await f.apiControl.restarters(f.site,captureAt,"migration");
  const saved = JSON.parse(readFileSync(join(f.site.runDir,run,captureAt.action,captureAt.slot,prior.name),"utf8"));
  expect(saved.inventory.unknown).toContain("unsupported-restarter-kind");
  await setAdmission(f.site.root,run,"closed");
  expect(await f.apiControl.inhibit(f.site,prior,captureAt,f.slotFor("b"),"migration")).toEqual({strictness:"migration",check:{ok:false,reason:"restarter-unknown"},journal:null});
  expect(f.inventory.entries[0].enabled).toBe(true);
});

it("rejects unexpected fields in a restarter snapshot", async () => {
  const f = restarterFixture();
  f.ports.inventory = async () => ({...structuredClone(f.inventory),unexpected:true});
  await expect(createRestarterControl(f.ports).restarters(f.site,captureAt,"migration")).rejects.toThrow();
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
  await expect(createRestarterControl(f.ports).restarters(f.site,captureAt,"migration")).rejects.toThrow();
  expect(readdirSync(join(f.site.runDir,run,captureAt.action,captureAt.slot))).toEqual([]);
});

it("returns a slot-bound journal when inhibition changes a restarter", async () => {
  const f = restarterFixture();
  const prior = await f.apiControl.restarters(f.site, captureAt,"migration");
  await setAdmission(f.site.root, run, "closed");
  const at = f.slotFor("b");
  const result = await f.apiControl.inhibit(f.site, prior, captureAt, at,"migration");
  expect(result).toMatchObject({check:{ok:true}, journal:{name:"journal.json"}});
  const journal = (result as unknown as {journal:{name:string;sha256:string;bytes:number}}).journal;
  const bytes = readFileSync(join(f.site.runDir,run,at.action,at.slot,journal.name));
  expect(journal.bytes).toBe(bytes.length);
  expect(journal.sha256).toBe(createHash("sha256").update(bytes).digest("hex"));
});

it("requires the exact journal to certify inhibition", async () => {
  const f = restarterFixture();
  const prior = await f.apiControl.restarters(f.site, captureAt,"migration");
  await setAdmission(f.site.root, run, "closed");
  const source = f.slotFor("b");
  const inhibited = await f.apiControl.inhibit(f.site, prior, captureAt, source,"migration");
  if (!inhibited.journal) throw Error("missing journal");
  const journal = {artifact:inhibited.journal,from:source};
  const observeSlot = "observe-11111111111141118111111111111111";
  expect(await f.apiControl.inhibited(f.site,prior,captureAt,journal,f.slotFor("c",observeSlot),"migration")).toEqual({strictness:"migration",ok:true});
  expect((await f.apiControl.inhibited(f.site,prior,captureAt,null,f.slotFor("d",observeSlot),"migration")).ok).toBe(false);
  const damaged = {...journal,artifact:{...journal.artifact,sha256:"f".repeat(64)}};
  expect((await f.apiControl.inhibited(f.site,prior,captureAt,damaged,f.slotFor("e",observeSlot),"migration")).ok).toBe(false);
});

it("rejects a journal paired with a different snapshot during restore", async () => {
  const f = restarterFixture();
  Object.assign(f.inventory.entries[0],{id:"terminal-1",label:"terminal-1",kind:"terminal",session:null});
  const prior = await f.apiControl.restarters(f.site,captureAt,"migration"), other = f.slotFor("f");
  const otherPrior = await f.apiControl.restarters(f.site,other,"migration");
  await setAdmission(f.site.root,run,"closed");
  const journal = await inhibitFixture(f,prior,f.slotFor("b"));
  await setAdmission(f.site.root,run,"normal");
  expect((await f.apiControl.restoreExternal(f.site,otherPrior,other,journal,true,f.slotFor("c"),"migration")).ok).toBe(false);
  expect((await f.apiControl.restoreExternal(f.site,prior,captureAt,null,true,f.slotFor("d"),"migration")).ok).toBe(false);
  expect(f.inventory.entries[0].recovery).toBe(false);
  expect(await f.apiControl.restoreExternal(f.site,prior,captureAt,journal,true,f.slotFor("e"),"migration")).toEqual({strictness:"migration",ok:true});
});

it("returns the durable journal if an inhibition reply is lost", async () => {
  const f = restarterFixture(), prior = await f.apiControl.restarters(f.site,captureAt,"migration");
  await setAdmission(f.site.root,run,"closed");
  const original = f.ports.inhibit;
  f.ports.inhibit = async (site,row) => {await original(site,row); throw Error("reply lost");};
  const at = f.slotFor("b"), result = await f.apiControl.inhibit(f.site,prior,captureAt,at,"migration");
  expect(result.check.ok).toBe(false);
  if (!result.journal) throw Error("missing journal");
  expect(f.inventory.entries[0].recovery).toBe(false);
  const observe = f.slotFor("c","observe-11111111111141118111111111111111");
  expect(await f.apiControl.inhibited(f.site,prior,captureAt,{artifact:result.journal,from:at},observe,"migration")).toEqual({strictness:"migration",ok:true});
});

it("does not invent a journal when the prior inventory is already inhibited", async () => {
  const f = restarterFixture();
  Object.assign(f.inventory.entries[0],{enabled:false,recovery:false});
  const prior = await f.apiControl.restarters(f.site,captureAt,"migration");
  await setAdmission(f.site.root,run,"closed");
  expect(await f.apiControl.inhibit(f.site,prior,captureAt,f.slotFor("b"),"migration")).toEqual({strictness:"migration",check:{ok:true},journal:null});
  const observe = f.slotFor("c","observe-11111111111141118111111111111111");
  expect((await f.apiControl.inhibited(f.site,prior,captureAt,null,observe,"migration")).ok).toBe(false);
});

it.each(["services","roster","normal","newer"] as const)("timer restoration follows the %s fence", async condition => {
  const f = restarterFixture();
  Object.assign(f.inventory.entries[0],{id:"timer",label:"fixture.timer",kind:"timer",enabled:true,active:false,recovery:true,pid:null,birth:null});
  const prior = await f.apiControl.restarters(f.site,captureAt,"migration");
  await setAdmission(f.site.root,run,"closed");
  const journal = await inhibitFixture(f,prior,f.slotFor("b"));
  await setAdmission(f.site.root,run,condition === "services" ? "services" : condition === "roster" ? "roster" : "normal");
  if (condition === "newer") {
    await setAdmission(f.site.root,run,"closed");
    await setAdmission(f.site.root,run,"normal");
  }
  const result = await f.apiControl.restoreExternal(f.site,prior,captureAt,journal,true,f.slotFor("c"),"migration");
  expect(result.ok).toBe(condition === "normal");
  expect(f.inventory.entries[0].enabled).toBe(condition === "normal");
  expect(f.inventory.entries[0].active).toBe(false);
});

it.each(["service","cron"] as const)("defers %s activation until verified normal admission", async kind => {
  const f = restarterFixture();
  Object.assign(f.inventory.entries[0],{kind,active:false,pid:null,birth:null,definition:kind === "cron" ? "# saved\n0 * * * * /fixture/task\n" : f.definition});
  const prior = await f.apiControl.restarters(f.site,captureAt,"migration");
  await setAdmission(f.site.root,run,"closed");
  const journal = await inhibitFixture(f,prior,f.slotFor("b"));
  await setAdmission(f.site.root,run,"services");
  expect((await f.apiControl.restoreExternal(f.site,prior,captureAt,journal,true,f.slotFor("c"),"migration")).ok).toBe(false);
  expect(f.inventory.entries[0].enabled).toBe(false);
  await setAdmission(f.site.root,run,"normal");
  expect((await f.apiControl.restoreExternal(f.site,prior,captureAt,journal,false,f.slotFor("d"),"migration")).ok).toBe(false);
  expect(f.inventory.entries[0].enabled).toBe(false);
  expect(await f.apiControl.restoreExternal(f.site,prior,captureAt,journal,true,f.slotFor("e"),"migration")).toEqual({strictness:"migration",ok:true});
  expect(f.inventory.entries[0]).toMatchObject({enabled:true,active:false,masked:false,definition:kind === "cron" ? "# saved\n0 * * * * /fixture/task\n" : f.definition});
});

it("does not restore a timer that starts after the initial observation", async () => {
  const f = restarterFixture();
  Object.assign(f.inventory.entries[0],{id:"timer",label:"fixture.timer",kind:"timer",enabled:true,active:false,recovery:true,pid:null,birth:null});
  const prior = await f.apiControl.restarters(f.site,captureAt,"migration");
  await setAdmission(f.site.root,run,"closed");
  const journal = await inhibitFixture(f,prior,f.slotFor("b"));
  await setAdmission(f.site.root,run,"normal");
  const inventory = f.ports.inventory, restore = f.ports.restore;
  let observations = 0, effects = 0;
  f.ports.inventory = async (site,id) => {
    observations++;
    if (observations === 2) f.inventory.entries[0].active = true;
    return inventory(site,id);
  };
  f.ports.restore = async (site,row) => { effects++; await restore(site,row); };
  expect((await f.apiControl.restoreExternal(f.site,prior,captureAt,journal,true,f.slotFor("c"),"migration")).ok).toBe(false);
  expect(effects).toBe(0);
});

it("split restore keeps recurring jobs and terminal recovery off until normal admission",async()=>{
  const f=restarterFixture(),manager=f.inventory.entries[0];
  const idle={...manager,id:"idle",label:"idle.service",active:false,pid:null,birth:null};
  const timer={...idle,kind:"timer" as const,active:true};
  const deferred=[idle,{...timer,id:"daily",label:"daily.timer"},{...timer,id:"hourly",label:"hourly.timer"},
    {...idle,kind:"cron" as const,id:"schedule",label:"schedule"},
    {...manager,kind:"terminal" as const,id:"terminal-1",label:"t1"},
    {...manager,kind:"terminal" as const,id:"terminal-2",label:"t2"}];
  f.inventory.entries=[manager,...deferred];
  const prior=await f.apiControl.restarters(f.site,captureAt,"migration");
  await setAdmission(f.site.root,run,"closed");
  const journal=await inhibitFixture(f,prior,f.slotFor("b"));
  const restore=(slot:string,phase:"services"|"deferred",verified=phase==="deferred")=>
    f.apiControl.restoreExternal(f.site,prior,captureAt,journal,verified,f.slotFor(slot),"migration",{},null,phase);
  const original=f.ports.restore,effects:string[]=[];
  f.ports.restore=async(site,row)=>{ effects.push(row.id);await original(site,row); };
  await setAdmission(f.site.root,run,"services");
  expect((await restore("c","services")).ok).toBe(false);
  await grantService(f.site.root,{run,generation:readPauseGeneration(f.site.root)!,mode:f.saved.mode,label:f.saved.label,definitionSha256:f.saved.definitionSha256});
  expect(await restore("d","deferred")).toMatchObject({ok:false,reason:"not-authorized"});
  expect(effects).toEqual([]);
  expect((await restore("e","services")).ok).toBe(true);
  expect(effects).toEqual([manager.id]);
  expect(deferred.every(row=>!row.enabled && !row.recovery)).toBe(true);
  await setAdmission(f.site.root,run,"roster");
  expect((await restore("f","deferred")).ok).toBe(false);
  await revokePermits(f.site.root,run);await setAdmission(f.site.root,run,"normal");
  expect((await restore("1","services")).ok).toBe(false);
  expect((await restore("2","deferred",false)).ok).toBe(false);
  expect(effects).toEqual([manager.id]);
  expect((await restore("3","deferred")).ok).toBe(true);
  expect(effects).toEqual([manager.id,...deferred.map(row=>row.id).sort()]);
  expect(deferred.every(row=>row.enabled && row.recovery)).toBe(true);
  expect(idle.active).toBe(false);
  await setAdmission(f.site.root,run,"closed");await setAdmission(f.site.root,run,"normal");
  expect((await restore("4","deferred")).ok).toBe(false);
});

it("login and core recovery cannot reopen a writer", async () => {
  const f = restarterFixture();
  const base = f.inventory.entries[0];
  const timer = {...base,id:"timer",kind:"timer" as const,definition:"timer bytes",enabled:false,active:true,pid:null,birth:null};
  (f.inventory.entries as typeof timer[]).push(timer);
  const priorTimers = [timer.enabled,timer.active];
  const prior = await f.apiControl.restarters(f.site, captureAt,"migration");
  await setAdmission(f.site.root,run,"closed");
  const journal = await inhibitFixture(f,prior,f.slotFor("b"));
  const writerBirths:string[] = [];
  for (const row of f.inventory.entries) if (row.enabled || row.recovery || row.kind === "timer" && row.active) writerBirths.push(row.id);
  expect(writerBirths).toEqual([]);
  expect(f.inventory.entries.find(row => row.id === "unit")?.pid).toBe(123);
  await setAdmission(f.site.root,run,"services");
  const generation = readPauseGeneration(f.site.root);
  if (generation === null) throw Error("missing generation");
  await grantService(f.site.root,{run,generation,mode:f.saved.mode,label:f.saved.label,definitionSha256:f.saved.definitionSha256});
  expect((await f.apiControl.restoreExternal(f.site,prior,captureAt,journal,false,f.slotFor("c"),"migration")).ok).toBe(false);
  expect(timer.enabled).toBe(false);
  await revokePermits(f.site.root,run);
  await setAdmission(f.site.root,run,"normal");
  expect(await f.apiControl.restoreExternal(f.site,prior,captureAt,journal,true,f.slotFor("d"),"migration")).toEqual({strictness:"migration",ok:true});
  expect([timer.enabled,timer.active,timer.recovery]).toEqual([priorTimers[0],false,false]);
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
  const prior = await f.apiControl.restarters(site,captureAt,"migration");
  await setAdmission(site.root,run,"closed");
  expect((await f.apiControl.inhibit(site,prior,captureAt,f.slotFor("b"),"migration")).check).toEqual({ok:true});
  expect([owner.enabled,owner.recovery,owner.pid]).toEqual([true,true,901]);
  expect([lookalike.enabled,lookalike.recovery]).toEqual([false,false]);
});

it("holds an unowned terminal before changing any restarter", async () => {
  const f = restarterFixture();
  const unknown = {...f.inventory.entries[0],id:"terminal-unknown",label:"terminal-unknown",kind:"terminal" as const,session:null,owned:false};
  (f.inventory.entries as typeof unknown[]).push(unknown);
  const prior = await f.apiControl.restarters(f.site,captureAt,"migration");
  await setAdmission(f.site.root,run,"closed");
  const at = f.slotFor("b");
  expect((await f.apiControl.inhibit(f.site,prior,captureAt,at,"migration")).check.ok).toBe(false);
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
  const prior = await f.apiControl.restarters(f.site,captureAt,"migration");
  if (condition === "changed") other.definition = "changed";
  if (condition === "missing") (f.inventory.entries as typeof other[]).pop();
  if (condition === "foreign") other.owned = false;
  await setAdmission(f.site.root,run,"closed");
  const at = f.slotFor("b");
  expect((await f.apiControl.inhibit(f.site,prior,captureAt,at,"migration")).check.ok).toBe(false);
  expect([base.enabled,base.recovery]).toEqual([true,true]);
  expect(readdirSync(join(f.site.runDir,run,at.action,at.slot))).toEqual([]);
});

it("rechecks admission immediately before an inhibition effect", async () => {
  const f = restarterFixture(), prior = await f.apiControl.restarters(f.site,captureAt,"migration");
  await setAdmission(f.site.root,run,"closed");
  const actual = admission.readAdmission;
  let reads = 0, effects = 0;
  const original = f.ports.inhibit;
  f.ports.inhibit = async (site,row) => { effects++; await original(site,row); };
  const spy = vi.spyOn(admission,"readAdmission").mockImplementation(async root => {
    const state = await actual(root);
    reads++;
    return reads === 3 && state.state === "valid" ? {...state,generation:state.generation+1} : state;
  });
  onTestFinished(() => spy.mockRestore());
  const result = await f.apiControl.inhibit(f.site,prior,captureAt,f.slotFor("b"),"migration");
  expect(result).toEqual({strictness:"migration",check:{ok:false,reason:"not-authorized"},journal:null});
  expect(effects).toBe(0);
  expect(f.inventory.entries[0].enabled).toBe(true);
});

it("rechecks admission immediately before a restoration effect", async () => {
  const f = restarterFixture();
  Object.assign(f.inventory.entries[0],{id:"terminal-1",label:"terminal-1",kind:"terminal",session:null});
  const prior = await f.apiControl.restarters(f.site,captureAt,"migration");
  await setAdmission(f.site.root,run,"closed");
  const journal = await inhibitFixture(f,prior,f.slotFor("b"));
  await setAdmission(f.site.root,run,"normal");
  const actual = admission.readAdmission;
  let reads = 0, effects = 0;
  const original = f.ports.restore;
  f.ports.restore = async (site,row) => { effects++; await original(site,row); };
  const spy = vi.spyOn(admission,"readAdmission").mockImplementation(async root => {
    const state = await actual(root);
    reads++;
    return reads === 3 && state.state === "valid" ? {...state,generation:state.generation+1} : state;
  });
  onTestFinished(() => spy.mockRestore());
  const result = await f.apiControl.restoreExternal(f.site,prior,captureAt,journal,true,f.slotFor("c"),"migration");
  expect(result).toEqual({strictness:"migration",ok:false,reason:"not-authorized"});
  expect(effects).toBe(0);
  expect(f.inventory.entries[0].recovery).toBe(false);
});

it("holds an inhibition whose admission changes during the effect", async () => {
  const f = restarterFixture(), prior = await f.apiControl.restarters(f.site,captureAt,"migration");
  await setAdmission(f.site.root,run,"closed");
  const actual = admission.readAdmission;
  let reads = 0;
  const spy = vi.spyOn(admission,"readAdmission").mockImplementation(async root => {
    const state = await actual(root);
    reads++;
    return reads === 4 && state.state === "valid" ? {...state,generation:state.generation+1} : state;
  });
  onTestFinished(() => spy.mockRestore());
  const result = await f.apiControl.inhibit(f.site,prior,captureAt,f.slotFor("b"),"migration");
  expect(result.check).toEqual({ok:false,reason:"not-authorized"});
  expect(result.journal).not.toBeNull();
  expect(f.inventory.entries[0].enabled).toBe(false);
});

it("holds a restoration whose admission changes during the effect", async () => {
  const f = restarterFixture();
  Object.assign(f.inventory.entries[0],{id:"terminal-1",label:"terminal-1",kind:"terminal",session:null});
  const prior = await f.apiControl.restarters(f.site,captureAt,"migration");
  await setAdmission(f.site.root,run,"closed");
  const journal = await inhibitFixture(f,prior,f.slotFor("b"));
  await setAdmission(f.site.root,run,"normal");
  const actual = admission.readAdmission;
  let reads = 0;
  const spy = vi.spyOn(admission,"readAdmission").mockImplementation(async root => {
    const state = await actual(root);
    reads++;
    return reads === 4 && state.state === "valid" ? {...state,generation:state.generation+1} : state;
  });
  onTestFinished(() => spy.mockRestore());
  const result = await f.apiControl.restoreExternal(f.site,prior,captureAt,journal,true,f.slotFor("c"),"migration");
  expect(result).toEqual({strictness:"migration",ok:false,reason:"not-authorized"});
  expect(f.inventory.entries[0].recovery).toBe(true);
});

it("fresh observation holds if recovery returns after inhibition", async () => {
  const f = restarterFixture();
  const prior = await f.apiControl.restarters(f.site, captureAt,"migration");
  await setAdmission(f.site.root,run,"closed");
  const journal = await inhibitFixture(f,prior,f.slotFor("b"));
  const observation = "observe-11111111111141118111111111111111";
  expect(await f.apiControl.inhibited(f.site,prior,captureAt,journal,f.slotFor("c",observation),"migration")).toEqual({strictness:"migration",ok:true});
  Object.assign(f.inventory.entries[0],{recovery:true});
  expect((await f.apiControl.inhibited(f.site,prior,captureAt,journal,f.slotFor("d",observation),"migration")).ok).toBe(false);
});

it("holds if an unknown restarter appears after inhibition", async () => {
  const f = restarterFixture(), prior = await f.apiControl.restarters(f.site,captureAt,"migration");
  await setAdmission(f.site.root,run,"closed");
  const journal = await inhibitFixture(f,prior,f.slotFor("b"));
  f.inventory.unknown = ["later-unknown"];
  const at = f.slotFor("c","observe-11111111111141118111111111111111");
  expect((await f.apiControl.inhibited(f.site,prior,captureAt,journal,at,"migration")).ok).toBe(false);
  expect(readdirSync(join(f.site.runDir,run,at.action,at.slot))).toEqual([]);
});

it("does not restore an old journal during a later plain maintenance pause", async () => {
  const f = restarterFixture();
  Object.assign(f.inventory.entries[0],{id:"terminal-1",label:"terminal-1",kind:"terminal",session:null});
  const prior = await f.apiControl.restarters(f.site,captureAt,"migration");
  await setAdmission(f.site.root,run,"closed");
  const journal = await inhibitFixture(f,prior,f.slotFor("b"));
  await setAdmission(f.site.root,run,"normal");
  await beginPause(f.site.root,"bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb");
  const spy = vi.spyOn(admission,"readAdmission").mockImplementation(async root => {
    const generation = readPauseGeneration(root);
    if (generation === null) return {state:"invalid",reason:"admission-invalid"};
    return {state:"valid",mode:"normal",run:null,generation};
  });
  onTestFinished(() => spy.mockRestore());
  expect((await f.apiControl.restoreExternal(f.site,prior,captureAt,journal,true,f.slotFor("c"),"migration")).ok).toBe(false);
  expect(f.inventory.entries[0].recovery).toBe(false);
});

it("does not certify old inhibition for a newer closed generation", async () => {
  const f = restarterFixture();
  const prior = await f.apiControl.restarters(f.site,captureAt,"migration");
  await setAdmission(f.site.root,run,"closed");
  const journal = await inhibitFixture(f,prior,f.slotFor("b"));
  await setAdmission(f.site.root,run,"services");
  await setAdmission(f.site.root,run,"closed");
  const at = f.slotFor("c","observe-11111111111141118111111111111111");
  expect((await f.apiControl.inhibited(f.site,prior,captureAt,journal,at,"migration")).ok).toBe(false);
  expect(readdirSync(join(f.site.runDir,run,at.action,at.slot))).toEqual([]);
});

it("holds an inhibited restarter without a service permit and writes nothing", async () => {
  const f = restarterFixture();
  const prior = await f.apiControl.restarters(f.site, captureAt,"migration");
  await setAdmission(f.site.root, run, "closed");
  const journal = await inhibitFixture(f,prior,f.slotFor("e"));
  await setAdmission(f.site.root, run, "services");
  const at = f.slotFor("b");
  expect((await f.apiControl.restoreExternal(f.site,prior,captureAt,journal,false,at,"migration")).ok).toBe(false);
  expect(f.inventory.entries[0].enabled).toBe(false);
  expect(readdirSync(join(f.site.runDir,run,at.action,at.slot))).toEqual([]);
});

it("does not restore a restarter with a permit for another definition", async () => {
  const f = restarterFixture(), prior = await f.apiControl.restarters(f.site,captureAt,"migration");
  await setAdmission(f.site.root,run,"closed");
  const journal = await inhibitFixture(f,prior,f.slotFor("e"));
  await setAdmission(f.site.root,run,"services");
  const generation = readPauseGeneration(f.site.root);
  if (generation === null) throw Error("missing generation");
  await grantService(f.site.root,{run,generation,mode:f.saved.mode,label:f.saved.label,definitionSha256:"f".repeat(64)});
  const at = f.slotFor("b");
  expect((await f.apiControl.restoreExternal(f.site,prior,captureAt,journal,false,at,"migration")).ok).toBe(false);
  expect(f.inventory.entries[0].enabled).toBe(false);
  expect(readdirSync(join(f.site.runDir,run,at.action,at.slot))).toEqual([]);
});

it("restores a restarter only for a matching restricted service permit", async () => {
  const f = restarterFixture();
  const prior = await f.apiControl.restarters(f.site, captureAt,"migration");
  await setAdmission(f.site.root, run, "closed");
  const journal = await inhibitFixture(f,prior,f.slotFor("e"));
  await setAdmission(f.site.root, run, "services");
  const generation = readPauseGeneration(f.site.root);
  if (generation === null) throw Error("missing generation");
  await grantService(f.site.root,{run,generation,mode:f.saved.mode,label:f.saved.label,definitionSha256:f.saved.definitionSha256});
  expect(await f.apiControl.restoreExternal(f.site,prior,captureAt,journal,false,f.slotFor("b"),"migration")).toEqual({strictness:"migration",ok:true});
  expect(f.inventory.entries[0].enabled).toBe(true);
  expect(f.inventory.entries[0].recovery).toBe(true);
});

it.each(["invalid", "wrong-run", "stale", "normal", "closed"] as const)("holds restoration for %s admission", async condition => {
  const f = restarterFixture();
  const prior = await f.apiControl.restarters(f.site, captureAt,"migration");
  await setAdmission(f.site.root,run,"closed");
  const journal = await inhibitFixture(f,prior,f.slotFor("e"));
  if (condition === "wrong-run" || condition === "stale") {
    await setAdmission(f.site.root,run,"normal");
    const owner = condition === "wrong-run" ? "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb" : run;
    await setAdmission(f.site.root,owner,"closed");
    await setAdmission(f.site.root,owner,"services");
  } else if (condition !== "closed") await setAdmission(f.site.root,run,condition === "normal" ? "normal" : "services");
  if (condition === "invalid") replaceFixtureFile(join(f.site.root,"roam","deploy-admission.json"),"invalid");
  const permit = vi.spyOn(admission,"hasServicePermit").mockResolvedValue(true);
  onTestFinished(() => permit.mockRestore());
  const at = f.slotFor("b");
  expect((await f.apiControl.restoreExternal(f.site,prior,captureAt,journal,false,at,"migration")).ok).toBe(false);
  expect(f.inventory.entries[0].enabled).toBe(false);
  expect(readdirSync(join(f.site.runDir,run,at.action,at.slot))).toEqual([]);
});

it.each(["services", "roster", "normal", "newer-pause", "unverified", "no-session"] as const)("terminal recovery follows the %s fence", async condition => {
  const f = restarterFixture();
  const session = piSessionId();
  Object.assign(f.inventory.entries[0],{id:"terminal-1",label:"terminal-1",kind:"terminal",session:condition === "no-session" ? null : session});
  const prior = await f.apiControl.restarters(f.site,captureAt,"migration");
  await setAdmission(f.site.root,run,"closed");
  const journal = await inhibitFixture(f,prior,f.slotFor("e"));
  await setAdmission(f.site.root,run,condition === "services" ? "services" : condition === "roster" ? "roster" : "normal");
  if (condition === "newer-pause") {
    await setAdmission(f.site.root,run,"closed");
    await setAdmission(f.site.root,run,"normal");
  }
  const at = f.slotFor("b");
  const result = await f.apiControl.restoreExternal(f.site,prior,captureAt,journal,condition !== "unverified",at,"migration");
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
  const prior = await f.apiControl.restarters(f.site,captureAt,"migration");
  await setAdmission(f.site.root,run,"closed");
  const journal = await inhibitFixture(f,prior,f.slotFor("b"));
  await setAdmission(f.site.root,run,"normal");
  expect(await f.apiControl.restoreExternal(f.site,prior,captureAt,journal,true,f.slotFor("c"),"migration")).toEqual({strictness:"migration",ok:true});
  expect([first.enabled,first.recovery,second.enabled,second.recovery]).toEqual([true,true,false,false]);
});

it("does not restore terminal recovery on an unenrolled site", async () => {
  const f = restarterFixture();
  const session = piSessionId();
  Object.assign(f.inventory.entries[0],{id:"terminal-1",label:"terminal-1",kind:"terminal",session});
  const prior = await f.apiControl.restarters(f.site,captureAt,"migration");
  await setAdmission(f.site.root,run,"closed");
  const journal = await inhibitFixture(f,prior,f.slotFor("e"));
  await setAdmission(f.site.root,run,"normal");
  unlinkSync(join(f.site.root,"roam","config.json"));
  const at = f.slotFor("b");
  expect((await f.apiControl.restoreExternal(f.site,prior,captureAt,journal,true,at,"migration")).ok).toBe(false);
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

it("refuses an enabled replacement for a disabled terminal",async()=>{
  const f=compatible(); f.state.keep=false;
  const {result,restore}=await f.close(); expect(result.check.ok).toBe(true);
  await setAdmission(f.site.root,run,"normal");
  f.state.address="t2"; f.state.keep=true;
  expect((await restore("3",true,{t1:"t2"})).ok).toBe(false);
});

function compatible(platform:"darwin"|"linux" = "linux", present = true) {
  const f = restarterFixture(), mac = platform === "darwin", directory = f.manager.directory;
  const site = {...f.site,role:mac ? "hub" as const : "box" as const};
  const label = mac ? hubServiceLabel(site.root,"v0") : "spider-roam-supervisor-v0.service";
  const extra = mac ? "example.agent" : "example.timer";
  const file = (id:string) => join(directory,id+(mac ? ".plist" : ""));
  const config = join(site.root,"roam","deploy","restarters.json");
  mkdirSync(dirname(config),{recursive:true,mode:0o700});
  const definition = (id:string) => mac ? `<plist><dict><key>Label</key><string>${id}</string></dict></plist>` : `[Unit]\nDescription=${id}\n`;
  const active = new Set<string>(), masks = new Set<string>(), effects:string[] = [];
  if (present) {
    for (const id of [label,extra,...(mac ? [] : ["idle.service"])]) replaceFixtureFile(file(id),definition(id));
    active.add(label); active.add(extra);
    replaceFixtureFile(config,JSON.stringify({version:1,extras:mac ? [{kind:"launchd",id:extra}] : [{kind:"systemd-timer",id:extra,drain:"work.service"},{kind:"systemd-service",id:"idle.service"}]}));
  }
  const hooks = {command:(_verb:string,_id:string)=>{},snapshot:()=>{},sync:()=>{}};
  const failed = new Set<string>();
  const state = {failOnStop:"",boot:"boot",birth:"shell",lostAfter:0,lingering:false,scheduled:false,moved:false,waiting:false,dispatched:false,keep:present,holder:true,gone:false,address:"t1",ignore:false,drain:false,foreign:false,fail:"",timeout:false};
  const reply = (s="",code=0,err="") => ({code,stdout:Buffer.from(s),stderr:Buffer.from(err)});
  const manager = {...f.manager,platform,async run(argv:readonly string[]) {
    const verb = argv[mac || argv[0] !== "/usr/bin/systemctl" ? 1 : 2], id = argv[3] ?? "";
    hooks.command(verb,id);
    if (state.fail === verb) { if (state.timeout) throw Error("timeout"); return reply("",2); }
    if (argv[0] === "/usr/bin/crontab") return reply("0 1 * * * secret-command\n");
    if (argv[0] === "/bin/ps" && state.lingering) return reply("55\n");
    if (argv[0] === "/bin/ps") return reply(active.has(label) || active.has(extra) ? [label,extra].filter(x=>active.has(x)).map(x=>x===label?"55":"56").join("\n") : "1\n");
    if (mac) {
      const domain = `gui/${manager.uid}`, name = argv[2]?.slice(domain.length+1);
      if (verb === "list") return reply(`PID\tStatus\tLabel\n-\t0\tother.job\n${[...active].map(x=>`${x===label?55:56}\t0\t${x}\n`).join("")}`);
      if (verb === "print" && state.scheduled && name===label && active.has(name)) return reply(`${domain}/${name} = {\n\tpath = ${file(name)}\n\tstate = spawn scheduled\n}\n`);
      if (verb === "print" && state.waiting && name!==label && active.has(name)) return reply(`${domain}/${name} = {\n\tpath = ${file(name)}\n\tstate = waiting\n}\n`);
      if (verb === "print") return active.has(name) ? reply(`${domain}/${name} = {\n\tpath = ${file(name)}\n\tstate = running\n\tpid = ${name===label?55:56}\n}\n`) : reply("",113,`Could not find service "${name}" in domain for user gui: ${manager.uid}`);
      if (verb === "bootout") { effects.push(verb); active.delete(name); lostReply(); return reply(); }
      if (verb === "bootstrap" && argv[2] === domain) { effects.push(verb); active.add(id === file(label) ? label : extra); lostReply(); return reply(); }
    } else {
      if (verb === "list-unit-files" || verb === "list-units") return reply(`other.service enabled enabled\n${state.foreign ? "spider-other.service disabled disabled\n" : ""}`);
      if (verb === "show") {
        const drain = id === "work.service", running = drain ? state.drain : active.has(id), masked = masks.has(id);
        const fields:Record<string,string> = {Id:id,ActiveState:failed.has(id)?"failed":running?"active":"inactive",Job:drain && state.dispatched ? "9" : "",UnitFileState:masked?"masked":present?"enabled":"",LoadState:masked?"masked":present?"loaded":"not-found",FragmentPath:masked?"/dev/null":present?file(id):"",DropInPaths:"",NeedDaemonReload:"no",MainPID:running ? id===label?"55":"56" :"0",Triggers:"work.service"};
        return reply(argv[4].slice("--property=".length).split(",").map(key=>`${key}=${fields[key]}\n`).join(""));
      }
      if (["stop","start"].includes(verb)) {
        effects.push(verb);
        if (verb==="stop") {
          active.delete(id);
          if (id===state.failOnStop) failed.add(id);
        } else {
          failed.delete(id); active.add(id);
        }
        lostReply(); return reply();
      }
    }
    throw Error("unexpected command");
  }};
  function lostReply() {
    if (state.lostAfter===effects.length) throw Error("timeout");
  }
  const route = {socket:f.inventory.core.socket,coreId:"core-1"};
  const ports = createPlatformRestarterPorts(site,route,{manager,async boot(){return state.boot;},async owner(){return {label:`com.spider.deploy.${run}`,pid:42,birth:"birth"};},
    terminals:{async roster(){return state.gone || state.moved || !present ? [] : [{address:state.address,createdAt:1,pid:92,birth:state.birth,session:piSessionId(1),ownerPid:93,ownerBirth:"pi"}];},
      async snapshot(){hooks.snapshot();return state.gone || !present ? [] : [{address:state.address,createdAt:1,pid:92,live:true,holder:state.holder,keep:state.keep}];},
      async setKeep(address:string,keep:boolean) {
        const journal = JSON.parse(readFileSync(join(site.runDir,run,"b".repeat(64),"act","journal.json"),"utf8"));
        expect(journal.prior.from).toEqual(captureAt);
        if (state.fail==="keep") throw Error("timeout");
        expect(address).toBe(state.address); effects.push(`keep-${keep}`);
        if (!state.ignore) state.keep=keep;
        lostReply();
      },async sync(){hooks.sync();}}});
  const api = createRestarterControl(ports), strict = "compatible" as const;
  const capture = () => api.restarters(site,captureAt,strict);
  async function close() {
    const prior = await capture(); await setAdmission(site.root,run,"closed");
    const from = f.slotFor("b"), result = await api.inhibit(site,prior,captureAt,from,strict);
    const journal = result.journal && {artifact:result.journal,from};
    const restore = (slot:string,verified=false,map?:Record<string,string>) => api.restoreExternal(site,prior,captureAt,journal,verified,f.slotFor(slot),strict,map);
    return {prior,result,restore,observe:()=>api.inhibited(site,prior,captureAt,journal,f.slotFor("c"),strict)};
  }
  return {...f,site,config,file,state,hooks,definition,effects,active,failed,masks,label,extra,api,capture,close,sha:createHash("sha256").update(definition(label)).digest("hex")};
}

it.each(["darwin","linux"] as const)("split restore never launches a vanished %s manager in the deferred phase",async platform=>{
  const f=compatible(platform),{prior,result}=await f.close();
  const journal={artifact:result.journal!,from:{run,action:"b".repeat(64),slot:"act"}};
  await setAdmission(f.site.root,run,"services");
  await grantService(f.site.root,{run,generation:readPauseGeneration(f.site.root)!,mode:platform==="linux"?"supervisor-v0":"hub-v0",label:f.label,definitionSha256:f.sha});
  expect((await f.api.restoreExternal(f.site,prior,captureAt,journal,false,f.slotFor("c"),"compatible",{},null,"services")).ok).toBe(true);
  expect([...f.active]).toEqual([f.label]);expect(f.state.keep).toBe(false);
  await revokePermits(f.site.root,run);await setAdmission(f.site.root,run,"normal");
  f.active.delete(f.label);
  expect((await f.api.restoreExternal(f.site,prior,captureAt,journal,true,f.slotFor("d"),"compatible",{},null,"deferred")).ok).toBe(false);
  expect([...f.active]).toEqual([]);expect(f.state.keep).toBe(false);
});

it.each(["darwin","linux"] as const)("compatible %s journals before effects and restores by admission",async platform=>{
  const f = compatible(platform), {prior,result,observe,restore} = await f.close();
  expect(result.check.ok).toBe(true); expect(result.journal).not.toBeNull();
  expect(prior.strictness).toBe("compatible"); expect(f.state.keep).toBe(false); expect([...f.active]).toEqual([]);
  const proof = await observe(); expect(proof.ok).toBe(true); expect(()=>requireMigrationRestarters(proof)).toThrow("migration");
  expect((await restore("d")).ok).toBe(false);
  await setAdmission(f.site.root,run,"services"); expect((await restore("e")).ok).toBe(false);
  await grantService(f.site.root,{run,generation:readPauseGeneration(f.site.root)!,mode:platform==="linux"?"supervisor-v0":"hub-v0",label:f.label,definitionSha256:f.sha});
  expect((await restore("f")).ok).toBe(true); expect([...f.active]).toEqual([f.label]);
  await setAdmission(f.site.root,run,"roster"); expect((await restore("1")).ok).toBe(true); expect(f.state.keep).toBe(false); expect(f.active.has(f.extra)).toBe(false);
  await revokePermits(f.site.root,run); await setAdmission(f.site.root,run,"normal"); expect((await restore("2")).ok).toBe(false);
  f.state.address="t2"; expect((await restore("3",true,{t1:"t2"})).ok).toBe(true);
  expect(f.state.keep).toBe(true); expect([...f.active].sort()).toEqual([f.label,f.extra].sort()); expect(f.masks.size).toBe(0);
});
it.each(["darwin","linux"] as const)("compatible %s absent entries need no effects",async platform=>{
  const f=compatible(platform,false), {result,observe,restore}=await f.close(); expect(result.check.ok).toBe(true);expect((await observe()).ok).toBe(true);
  await setAdmission(f.site.root,run,"normal");expect((await restore("d",true)).ok).toBe(true);expect(f.effects).toEqual([]);
});
it.each(["foreign","config","lost","drain","mismatch","changed","gone","off"])("compatible handles %s",async kind=>{
  if(kind==="drain") fakeReadbackTime();
  const f=compatible();
  if(kind==="foreign") f.state.foreign=true;
  if(kind==="config") replaceFixtureFile(f.config,'{"version":1,"extras":[{"kind":"launchd","id":"../bad"}]}');
  if(kind==="lost") f.state.holder=false;
  if(["foreign","config","lost"].includes(kind)){await expect(f.capture()).rejects.toThrow();expect(f.effects).toEqual([]);return;}
  if(kind==="off") f.state.keep=false;
  f.state.ignore=kind==="mismatch";f.state.drain=kind==="drain";
  const {result,restore}=await f.close();
  if(f.state.ignore||f.state.drain){expect(result.check.ok).toBe(false);return;}
  expect(result.check.ok).toBe(true);await setAdmission(f.site.root,run,"normal");
  const before=f.effects.length;
  if(kind==="changed") replaceFixtureFile(f.file(f.label),"different");
  f.state.gone=kind==="gone";const check=await restore("d",true);expect(check.ok).toBe(kind!=="changed");
  if(kind==="changed") expect(f.effects.slice(before)).toEqual([]);
  if(kind==="gone") expect(check.warnings).toContain("keep not restored: terminal replaced");
  if(kind==="off") expect(f.effects.some(x=>x.startsWith("keep"))).toBe(false);
});

it.each(["list","print","bootout","bootstrap","-axo","list-unit-files","list-units","show","stop","start","-l"])("compatible holds on failure or timeout of %s",async verb=>{
  if(verb==="-axo") fakeReadbackTime();
  for (const timeout of [false,true]) {
    const f=compatible(["list","print","bootout","bootstrap","-axo"].includes(verb)?"darwin":"linux");
    f.state.timeout=timeout;
    if(["list","print","list-unit-files","list-units","show","-l"].includes(verb)) {
      f.state.fail=verb;await expect(f.capture()).rejects.toThrow();continue;
    }
    const restoring=["bootstrap","start"].includes(verb);
    if(!restoring) f.state.fail=verb;
    const {result,restore}=await f.close();
    if(!restoring){expect(result.check.ok).toBe(false);continue;}
    expect(result.check.ok).toBe(true);await setAdmission(f.site.root,run,"normal");f.state.fail=verb;expect((await restore("c",true)).ok).toBe(false);
  }
});

it("matches an alphanumeric terminal address to the numeric registry key",()=>{
  const f=fixture(), dir=f.manager.directory;
  replaceFixtureFile(join(dir,"terminals.json"),JSON.stringify({next_id:21,terminals:{20:{address:"t1b",created_ms:10,keep:false}}}));
  expect(()=>syncTerminalKeep(dir,"t1b",10,false)).not.toThrow();
});
it("holds when the holder disappears after capture and never toggles a lost pane",async()=>{
  const f=compatible(),prior=await f.capture();await setAdmission(f.site.root,run,"closed");
  f.state.holder=false;
  expect((await f.api.inhibit(f.site,prior,captureAt,f.slotFor("c"),"compatible")).check.ok).toBe(false);
  expect(f.effects).toEqual([]);
});
it("restores keep on the original address only after verification",async()=>{
  const f=compatible();f.state.address="t1b";const {result,restore}=await f.close();
  expect(result.check.ok).toBe(true);await setAdmission(f.site.root,run,"normal");
  expect((await restore("c",true)).ok).toBe(true);expect(f.state.keep).toBe(true);
});
it("refuses an invalid grade or a compatible snapshot supplied as migration evidence",async()=>{
  const f=compatible(),prior=await f.capture();await setAdmission(f.site.root,run,"closed");
  await expect(f.api.restarters(f.site,f.slotFor("e"),undefined as never)).rejects.toThrow();
  const result=await f.api.inhibit(f.site,prior,captureAt,f.slotFor("b"),"migration");
  expect(result.check.ok).toBe(false);expect(()=>requireMigrationRestarters(result)).toThrow();expect(f.effects).toEqual([]);
});
it.each(["permissions","duplicate","field","wrong-platform","duplicate-id"])("rejects %s in private extra configuration", async kind=>{
  const f=compatible(),spec={kind:"systemd-timer",id:"example.timer"};
  if(kind==="permissions") chmodSync(f.config,0o644);
  else replaceFixtureFile(f.config,kind==="duplicate" ? '{"version":1,"extras":[],"extras":[]}' : JSON.stringify({version:1,extras:kind==="field"?[{...spec,command:"no"}]:kind==="wrong-platform"?[{kind:"launchd",id:"job"}]:[spec,spec]}));
  await expect(f.capture()).rejects.toThrow();expect(f.effects).toEqual([]);
});
it("never starts an enabled but inactive supervisor or unmasks an existing mask",async()=>{
  const f=compatible();f.active.delete(f.label);f.masks.add("idle.service");
  const {result,restore}=await f.close();expect(result.check.ok).toBe(true);
  await setAdmission(f.site.root,run,"services");expect((await restore("c")).ok).toBe(true);
  expect(f.masks.has(f.label)).toBe(false);await setAdmission(f.site.root,run,"normal");
  expect((await restore("d",true)).ok).toBe(true);expect([...f.masks]).toEqual(["idle.service"]);expect([...f.active]).toEqual([f.extra]);
});
it("refuses a mismatched permit definition and records only hashed cron lines and definitions",async()=>{
  const f=compatible(),{prior,restore}=await f.close();
  const json=readFileSync(join(f.site.runDir,run,captureAt.action,captureAt.slot,prior.name),"utf8");
  expect(json).not.toContain("secret-command");expect(json).not.toContain("Description=");
  expect(JSON.parse(json).inventory.other).toMatchObject({count:1,cronCount:1,jobs:["other.service"]});
  await setAdmission(f.site.root,run,"services");
  await grantService(f.site.root,{run,generation:readPauseGeneration(f.site.root)!,mode:"supervisor-v0",label:f.label,definitionSha256:"0".repeat(64)});
  expect((await restore("c")).ok).toBe(false);expect(f.active.size).toBe(0);
});

it("requires a drained timer even when the dispatched service is still queued",async()=>{
  fakeReadbackTime();
  const f=compatible(); f.state.dispatched=true;
  const {result}=await f.close();expect(result.check.ok).toBe(false);expect(f.active.has(f.extra)).toBe(false);
});
it("leaves a journal for a keep timeout and never treats it as observed",async()=>{
  const f=compatible(); f.state.fail="keep";
  const {result,observe}=await f.close();expect(result.journal).not.toBeNull();expect(result.check.ok).toBe(false);expect((await observe()).ok).toBe(false);
});
it("does not restore keep if a holder was lost during restart",async()=>{
  const f=compatible(),{result,restore}=await f.close();expect(result.check.ok).toBe(true);
  await setAdmission(f.site.root,run,"normal");f.state.holder=false;
  expect((await restore("d",true)).ok).toBe(false);expect(f.effects).not.toContain("keep-true");
});

it("restores a loaded idle launch agent without starting a process",async()=>{
  const f=compatible("darwin");f.state.waiting=true;
  const {result,restore}=await f.close();expect(result.check.ok).toBe(true);expect(f.active.size).toBe(0);
  await setAdmission(f.site.root,run,"normal");expect((await restore("d",true)).ok).toBe(true);
  expect(f.active.has(f.extra)).toBe(true);
});
it("holds restricted restoration if terminal recovery came back",async()=>{
  const f=compatible();f.active.delete(f.label);const {result,restore}=await f.close();expect(result.check.ok).toBe(true);
  await setAdmission(f.site.root,run,"services");f.state.keep=true;expect((await restore("c")).ok).toBe(false);
});

it("holds compatible restoration on a stale generation even with verification",async()=>{
  const f=compatible(),{result,restore}=await f.close();expect(result.check.ok).toBe(true);
  await setAdmission(f.site.root,run,"normal");await setAdmission(f.site.root,run,"closed");await setAdmission(f.site.root,run,"normal");
  expect((await restore("c",true)).ok).toBe(false);expect(f.active.size).toBe(0);expect(f.state.keep).toBe(false);
});
it("refuses a missing or damaged compatible journal before restoration",async()=>{
  const f=compatible(),{result,prior}=await f.close();expect(result.check.ok).toBe(true);await setAdmission(f.site.root,run,"normal");
  const invalid={artifact:{...result.journal!,sha256:"a".repeat(64)},from:f.slotFor("b")};
  expect((await f.api.restoreExternal(f.site,prior,captureAt,invalid,true,f.slotFor("c"),"compatible")).ok).toBe(false);
  expect((await f.api.restoreExternal(f.site,prior,captureAt,null,true,f.slotFor("d"),"compatible")).ok).toBe(false);
  expect(f.active.size).toBe(0);expect(f.state.keep).toBe(false);
});

it("restores an unmapped surviving shell after its Pi moved",async()=>{
  const f=compatible(),{result,restore}=await f.close();expect(result.check.ok).toBe(true);
  await setAdmission(f.site.root,run,"normal");f.state.moved=true;
  expect((await restore("c",true)).ok).toBe(true);expect(f.state.keep).toBe(true);
});

function fakeReadbackTime() {
  vi.useFakeTimers({toFake:["performance","setTimeout","clearTimeout"]});
  onTestFinished(()=>{vi.useRealTimers();});
  vi.setTimerTickMode("nextTimerAsync");
}

it("stops the enabled supervisor without changing its unit file state and detects reactivation",async()=>{
  const f=compatible(), {result,observe}=await f.close();
  expect(result.check.ok).toBe(true);
  expect(f.effects).toEqual(["keep-false","stop","stop","stop"]);
  f.active.add(f.label);
  expect((await observe()).ok).toBe(false);
});

it("explicit stop leaves a Restart=always user service inactive for three seconds",async({skip})=>{
  if(process.platform!=="linux") return skip("Requires Linux user systemd");
  const ctl=(...args:string[])=>spawnSync("/usr/bin/systemctl",["--user",...args],{encoding:"utf8",timeout:3000});
  const manager=ctl("is-system-running");
  if(manager.status!==0 && manager.stdout?.trim()!=="degraded") return skip("No reachable user systemd manager");
  const unit=`test-stop-${randomUUID()}.service`;
  const start=spawnSync("/usr/bin/systemd-run",["--user",`--unit=${unit}`,"--property=Restart=always","--property=RestartSec=100ms","--property=Type=exec","/usr/bin/sleep","60"],{timeout:3000});
  try {
    expect(start.status).toBe(0);
    expect(ctl("is-active",unit).stdout.trim()).toBe("active");
    expect(ctl("stop",unit).status).toBe(0);
    const inactive=()=>{
      const result=ctl("show",unit,"--property=ActiveState","--value");
      // systemctl can return EXIT_PROGRAM_NOT_INSTALLED after transient unit collection.
      expect([0,4]).toContain(result.status);
      expect(result.stdout.trim()).toBe("inactive");
    };
    inactive();
    await delay(3000);
    inactive();
  } finally { ctl("stop",unit); }
});

for(const platform of ["darwin","linux"] as const) {
  const stop=platform==="darwin"?"bootout":"stop", start=platform==="darwin"?"bootstrap":"start";
  for(const prefix of [0,1,2,3,...(platform==="linux"?[4]:[])]) {
    it(`restores ${platform} after ${prefix} inhibit effects without repeating completed steps`,async()=>{
      const f=compatible(platform);
      if(!prefix) f.state.fail="keep";
      f.state.lostAfter=prefix;
      const {result,restore}=await f.close();
      expect(result.check.ok).toBe(false); expect(result.journal).not.toBeNull();
      expect(f.effects).toEqual(["keep-false",stop,stop,stop].slice(0,prefix));
      f.state.fail=""; f.state.lostAfter=0;
      await setAdmission(f.site.root,run,"normal");
      expect((await restore("c",false)).ok).toBe(false);
      expect((await restore("d",true)).ok).toBe(true);
      expect((await restore("e",true)).ok).toBe(true);
      expect(f.effects.slice(prefix)).toEqual(prefix?[...Array(Math.min(prefix-1,2)).fill(start),"keep-true"]:[]);
      expect([...f.active].sort()).toEqual([f.label,f.extra].sort()); expect(f.state.keep).toBe(true);
    });
  }
  it.each([1,2,3])(`resumes ${platform} restore after lost reply %i`,async n=>{
    const f=compatible(platform), {result,restore}=await f.close(); expect(result.check.ok).toBe(true);
    await setAdmission(f.site.root,run,"normal");
    const before=f.effects.length; f.state.lostAfter=before+n;
    expect((await restore("c",true)).ok).toBe(false); expect(f.effects.length).toBe(before+n);
    expect((await restore("d",true)).ok).toBe(true);
    expect(f.effects.slice(before)).toEqual([start,start,"keep-true"]);
  });
  it(`never starts a changed ${platform} definition`,async()=>{
    const f=compatible(platform), {result,restore}=await f.close(); expect(result.check.ok).toBe(true);
    await setAdmission(f.site.root,run,"normal");
    replaceFixtureFile(f.file(f.label),f.definition(f.label)+"\n");
    const before=f.effects.length;
    expect((await restore("c",true)).ok).toBe(false); expect(f.effects.slice(before)).toEqual([]);
  });
}

it("waits for the old hub PID after bootout and holds if it survives",async()=>{
  fakeReadbackTime(); const f=compatible("darwin"); f.state.lingering=true;
  const {result}=await f.close(); expect(result.check.ok).toBe(false);
  expect(f.effects).toEqual(["keep-false","bootout"]);
  expect(performance.now()).toBe(5000);
});
it("rechecks delayed launchd exit and startup without repeating either effect",async()=>{
  fakeReadbackTime(); const f=compatible("darwin"); f.state.lingering=true;
  f.hooks.command=verb=>{
    if(verb==="bootout") setTimeout(()=>{f.state.lingering=false;},4000);
    if(verb==="bootstrap") setTimeout(()=>{f.state.scheduled=false;},4000);
  };
  const {result,restore}=await f.close(); expect(result.check.ok).toBe(true);
  await setAdmission(f.site.root,run,"normal"); f.state.scheduled=true;
  expect((await restore("c",true)).ok).toBe(true);
  expect(f.effects).toEqual(["keep-false","bootout","bootout","bootstrap","bootstrap","keep-true"]);
});
it.each([false,true])("waits for a timer dispatch to drain, finishes: %s",async finishes=>{
  fakeReadbackTime(); const f=compatible(); f.state.drain=true;
  f.hooks.command=(verb,id)=>{
    if(verb==="stop" && id===f.extra && finishes) setTimeout(()=>{f.state.drain=false;},59000);
  };
  const {result}=await f.close(); expect(result.check.ok).toBe(finishes);
  if(!finishes) expect(performance.now()).toBe(60000);
});

it("holds before inhibition if the supervisor already failed",async()=>{
  const f=compatible(); f.active.delete(f.label); f.failed.add(f.label);
  await expect(f.capture()).rejects.toThrow(); expect(f.effects).toEqual([]);
});
it.each(["services","normal"] as const)("restores a supervisor that failed during stop in %s mode",async mode=>{
  const f=compatible(); f.state.failOnStop=f.label;
  const {result,observe,restore}=await f.close();
  expect(result.check.ok).toBe(true); expect(f.failed.has(f.label)).toBe(true);
  expect((await observe()).ok).toBe(true);
  if(mode==="services") {
    await setAdmission(f.site.root,run,"services");
    expect((await restore("d")).ok).toBe(false);
    await grantService(f.site.root,{run,generation:readPauseGeneration(f.site.root)!,mode:"supervisor-v0",label:f.label,definitionSha256:f.sha});
    expect((await restore("e")).ok).toBe(true); expect([...f.active]).toEqual([f.label]);
    await revokePermits(f.site.root,run);
  }
  await setAdmission(f.site.root,run,"normal");
  expect((await restore("f",true)).ok).toBe(true);
  expect(f.failed.size).toBe(0); expect(f.active.has(f.label)).toBe(true); expect(f.state.keep).toBe(true);
});
it.each([false,true])("drains a failed timer service only without a queued job, queued: %s",async queued=>{
  fakeReadbackTime(); const f=compatible(); f.failed.add("work.service"); f.state.dispatched=queued;
  const {result,restore}=await f.close(); expect(result.check.ok).toBe(!queued);
  if(queued) return;
  await setAdmission(f.site.root,run,"normal");
  expect((await restore("f",true)).ok).toBe(true);
  expect(f.active.has(f.extra)).toBe(true); expect(f.state.keep).toBe(true);
});
it.each([
  ["darwin","com.spider.roam.hub-v0"],["darwin","com.spider.roam.hub"],
  ["linux","spider-roam-supervisor-v0.service"],["linux","spider-roam-supervisor.service"],
] as const)("rejects controlled %s job %s in tolerate",async(platform,id)=>{
  const f=compatible(platform), kind=platform==="darwin"?"launchd":"systemd-service";
  replaceFixtureFile(f.file(id),f.definition(id));
  replaceFixtureFile(f.config,JSON.stringify({version:1,extras:[],tolerate:[{kind,id}]}));
  await expect(f.capture()).rejects.toThrow(); expect(f.effects).toEqual([]);
});
it.each(["darwin","linux"] as const)("records exact tolerated %s jobs and leaves them alone",async platform=>{
  const f=compatible(platform), mac=platform==="darwin", id=mac?"com.spider.side":"spider-other.service";
  const spec={kind:mac?"launchd":"systemd-service",id};
  if(mac) { f.active.add(id); f.state.waiting=true; } else f.state.foreign=true;
  const bytes=mac?f.definition(id).replace("</dict>","<key>StartInterval</key><integer>30</integer></dict>"):f.definition(id);
  replaceFixtureFile(f.file(id),bytes);
  await expect(f.capture()).rejects.toThrow();
  replaceFixtureFile(f.config,JSON.stringify({version:1,extras:[],tolerate:[spec]}));
  const {prior,result,observe,restore}=await f.close(); expect(result.check.ok).toBe(true);
  const saved=JSON.parse(readFileSync(join(f.site.runDir,run,captureAt.action,captureAt.slot,prior.name),"utf8"));
  expect(saved.inventory.identity.tolerate).toEqual([{...spec,path:f.file(id),sha:createHash("sha256").update(bytes).digest("hex")}]);
  expect((await observe()).ok).toBe(true);
  replaceFixtureFile(f.file(id),bytes+"\n");
  await setAdmission(f.site.root,run,"normal");
  expect((await restore("d",true)).ok).toBe(true);
  expect(f.effects).toEqual(["keep-false",mac?"bootout":"stop",mac?"bootstrap":"start","keep-true"]);
  unlinkSync(f.file(id));
  expect((await restore("e",true)).ok).toBe(true);
});
it.each(["duplicate","overlap","platform","field","builtin","prefix","array","invalid","suffix"])("rejects %s in tolerate",async kind=>{
  const f=compatible(), spec={kind:"systemd-service",id:"spider-other.service"};
  const invalid="spider-!bad.service";
  for (const id of [spec.id,invalid]) replaceFixtureFile(f.file(id),f.definition(id));
  const bad:Record<string,unknown>={duplicate:[spec,spec],overlap:[spec],platform:[{...spec,kind:"launchd"}],field:[{...spec,drain:"work.service"}],
    builtin:[{...spec,id:f.label}],prefix:[{...spec,id:"idle.service"}],array:null,invalid:[{...spec,id:invalid}],suffix:[{...spec,kind:"systemd-timer"}]};
  replaceFixtureFile(f.config,JSON.stringify({version:1,extras:kind==="overlap"?[spec]:[],tolerate:bad[kind]}));
  await expect(f.capture()).rejects.toThrow(); expect(f.effects).toEqual([]);
});

it.each(["keep","manager"])("rechecks admission between observing and changing %s during restore",async control=>{
  const f=compatible(), {result,restore}=await f.close(); expect(result.check.ok).toBe(true);
  await setAdmission(f.site.root,run,"normal");
  const moved=moveAdmissionBeforeEffect(f,control);
  const before=f.effects.length;
  expect((await restore("c",true)).ok).toBe(false); expect(moved()).toBe(true);
  expect(f.effects.slice(before)).toEqual(control==="manager"?[]:["start","start"]);
});
it.each(["keep","manager"])("rechecks admission between observing and changing %s during inhibition",async control=>{
  const f=compatible(), moved=moveAdmissionBeforeEffect(f,control);
  const {result}=await f.close();
  expect(result.journal).not.toBeNull(); expect(result.check.ok).toBe(false); expect(moved()).toBe(true);
  expect(f.effects).toEqual(control==="manager"?["keep-false"]:[]);
});
function moveAdmissionBeforeEffect(f:ReturnType<typeof compatible>,control:string) {
  const journal=join(f.site.runDir,run,"b".repeat(64),"act","journal.json");
  let moved=false;
  f.hooks.command=(verb,id)=>{ if(control==="manager" && verb==="show" && id===f.label && nodeFs.existsSync(journal)) moved=true; };
  f.hooks.snapshot=()=>{ if(control==="keep" && nodeFs.existsSync(journal)) moved=true; };
  const actual=admission.readAdmission;
  const spy=vi.spyOn(admission,"readAdmission").mockImplementation(async root=>{
    const state=await actual(root);
    return moved && state.state==="valid" ? {...state,generation:state.generation+1} : state;
  });
  onTestFinished(()=>spy.mockRestore());
  return ()=>moved;
}
it("rejects a restricted restore from another run even with no active service",async()=>{
  const f=compatible(); f.active.delete(f.label);
  const {result,restore}=await f.close(); expect(result.check.ok).toBe(true);
  await setAdmission(f.site.root,run,"services");
  const state=await readAdmission(f.site.root);
  if(state.state!=="valid") throw Error("invalid state");
  const spy=vi.spyOn(admission,"readAdmission").mockResolvedValue({...state,run:"bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb"});
  onTestFinished(()=>spy.mockRestore());
  expect((await restore("c")).ok).toBe(false);
});
it("refuses an idle controlled launch agent with a trigger",async()=>{
  const f=compatible("darwin"); f.state.waiting=true;
  replaceFixtureFile(f.file(f.extra),f.definition(f.extra).replace("</dict>","<key>StartInterval</key><integer>30</integer></dict>"));
  await expect(f.capture()).rejects.toThrow(); expect(f.effects).toEqual([]);
});
it("does not toggle a reused original terminal with a different process birth",async()=>{
  const f=compatible(), {result,restore}=await f.close(); expect(result.check.ok).toBe(true);
  await setAdmission(f.site.root,run,"normal"); f.state.birth="replacement";
  expect((await restore("c",true)).ok).toBe(false); expect(f.effects).not.toContain("keep-true");
});
it.each(["ignored","after-sync","boot"])("holds on keep restore drift: %s",async kind=>{
  const f=compatible(), {result,restore}=await f.close(); expect(result.check.ok).toBe(true);
  await setAdmission(f.site.root,run,"normal"); f.state.ignore=kind==="ignored";
  let synced=false;
  f.hooks.sync=()=>{
    synced=true;
    if(kind==="boot") f.state.boot="changed";
    if(kind==="after-sync") f.state.keep=false;
  };
  expect((await restore("c",true)).ok).toBe(false); expect(f.effects).toContain("keep-true");
  expect(synced).toBe(kind!=="ignored");
});

async function paneFixture() {
  const {site,manager}=fixture(), dir=manager.directory, root=join(site.root,"herdr");
  const route={coreId:"core-1",socket:join(dir,"core.sock")}, lock=join(dir,"core.lock");
  replaceFixtureFile(lock,route.socket); replaceFixtureFile(join(dir,"core.json"),JSON.stringify({id:route.coreId}));
  const stat=lstatSync(lock,{bigint:true}), registry=join(dir,"terminals.json");
  const pane={address:"t1",pid:123,created_ms:10,state:"live",keep:true,holder:"holder"};
  const save=(changes:Partial<typeof pane>={},pid=45)=>replaceFixtureFile(registry,JSON.stringify({next_id:2,terminals:{1:{...pane,...changes}},holder_pids:{holder:pid}}));
  save();
  const owner={sessionId:piSessionId(1),generation:"1",name:null,cwd:site.root,sessionFile:join(site.root,"session.jsonl"),
    terminal:{...route,terminalId:"1",address:pane.address,sessionNamespace:"test"}} as Owner;
  const processId={pid:pane.pid,startIdentity:"birth"};
  await createProcessPresence(root).record({...processId,kind:"top-level",sessionId:owner.sessionId,sessionName:null,sessionFile:owner.sessionFile,hcAddress:owner.terminal.address});
  await createTerminalRegistry(root).record({owner,recordedAt:1,coreStartedAt:1,environment:{agentDirectory:site.agentDir,extensionArguments:[]}});
  const held=await claimIdLock(root,owner.sessionId,processId,async()=>({kind:"absent"}),{bootId:async()=>"boot"});
  onTestFinished(()=>held.release());
  const spy=vi.spyOn(local,"probeLocalProcess").mockResolvedValue({kind:"live",startIdentity:"birth",pi:true});
  onTestFinished(()=>spy.mockRestore());
  const state={hello:()=>{},lost:false,boot:"boot",attached:true}, sent:{address:string;keep:boolean}[]=[];
  const ports=pinnedPanes(site,route,async()=>state.boot,{
    async snapshot(){return {seq:1,channel:null,terminals:[{...pane}]};},
    async setKeep(address,keep,guard){
      state.hello(); guard?.(dir); sent.push({address,keep}); pane.keep=keep; save();
      if(state.lost) throw Error("reply lost");
    },
    async sync(address,createdAt,keep){syncTerminalKeep(dir,address,createdAt,keep);},
  },{
    async status(){return {core:{id:route.coreId},pid:42,holders:state.attached?[{instance:"holder",pid:45,terminals:1}]:[]};},
    async birth(){return "birth";}, async descriptors(){return [{path:lock,dev:stat.dev,ino:stat.ino}];},
  });
  return {ports,state,sent,save};
}

it("pinned panes prove the roster against the ID lock boot and live holder",async()=>{
  const {ports,state}=await paneFixture();
  expect(await ports.roster()).toEqual([{address:"t1",pid:123,birth:"birth",session:piSessionId(1),createdAt:10,ownerPid:123,ownerBirth:"birth"}]);
  state.boot="other"; await expect(ports.roster()).rejects.toThrow("terminal-unverified");
  state.boot="boot"; state.attached=false; await expect(ports.roster()).rejects.toThrow("terminal-unverified");
});
it.each(["holder","holder-pid","registry"])("pinned panes reject %s drift after hello without sending keep",async kind=>{
  const {ports,state,sent,save}=await paneFixture(), [bound]=await ports.roster();
  state.hello=()=>{
    if(kind==="holder") save({holder:"replacement"});
    if(kind==="holder-pid") save({},46);
    if(kind==="registry") save({created_ms:11});
  };
  await expect(ports.setKeep("t1",false,bound)).rejects.toThrow("terminal-drift"); expect(sent).toEqual([]);
});
it("pinned panes surface a lost keep reply once and compare registry with the core",async()=>{
  const {ports,state,sent,save}=await paneFixture(), [bound]=await ports.roster();
  state.lost=true;
  await expect(ports.setKeep("t1",false,bound)).rejects.toThrow("reply lost");
  expect(sent).toEqual([{address:"t1",keep:false}]); expect(await ports.snapshot()).toMatchObject([{keep:false,holder:true}]);
  save({keep:true}); await expect(ports.snapshot()).rejects.toThrow("terminal-drift");
});

it("restores only a missing extra service after independent recoveries",async()=>{
  const f=compatible(); f.active.add("idle.service"); f.state.lostAfter=4;
  const {result,restore}=await f.close(); expect(result.check.ok).toBe(false); expect(result.journal).not.toBeNull();
  expect(f.active.size).toBe(0);
  f.active.add(f.label); f.active.add(f.extra); f.state.keep=true;
  await setAdmission(f.site.root,run,"normal");
  const before=f.effects.length;
  expect((await restore("d",true)).ok).toBe(true);
  expect(f.effects.slice(before)).toEqual(["start"]); expect(f.active.has("idle.service")).toBe(true);
});
function replacementArtifact(f:ReturnType<typeof compatible>, entries:unknown[]) {
  const from = f.slotFor("9"), body = Buffer.from(canonicalJson({version:1,run,action:from.action,replacements:entries}));
  writeFileSync(join(f.site.runDir,run,from.action,from.slot,"replacements.json"),body,{mode:0o600,flag:"wx"});
  return {artifact:{name:"replacements.json",sha256:createHash("sha256").update(body).digest("hex"),bytes:body.length},from};
}

it.each(["darwin","linux"] as const)("restores an authorized replacement definition on %s",async platform=>{
  const f=compatible(platform), {prior,result}=await f.close(); expect(result.check.ok).toBe(true);
  const newDefinition=f.definition(f.label)+"\n", newSha=createHash("sha256").update(newDefinition).digest("hex");
  const kind=platform==="darwin" ? "launchd" : "systemd-service";
  const replacements=replacementArtifact(f,[{kind,id:f.label,priorSha256:f.sha,newSha256:newSha}]);
  const saved=readFileSync(join(f.site.runDir,run,captureAt.action,captureAt.slot,prior.name));
  replaceFixtureFile(f.file(f.label),newDefinition);
  await setAdmission(f.site.root,run,"services");
  await grantService(f.site.root,{run,generation:readPauseGeneration(f.site.root)!,mode:platform==="darwin"?"hub-v0":"supervisor-v0",label:f.label,definitionSha256:newSha});
  const journal={artifact:result.journal!,from:f.slotFor("b")};
  const restored=await f.api.restoreExternal(f.site,prior,captureAt,journal,false,f.slotFor("c"),"compatible",undefined,replacements);
  expect(restored.ok).toBe(true); expect(f.active.has(f.label)).toBe(true);
  expect(readFileSync(join(f.site.runDir,run,captureAt.action,captureAt.slot,prior.name))).toEqual(saved);
});

it.each(["absent","null","empty","invalid"] as const)("prior-only restore handles %s replacement evidence",async evidence=>{
  const f=compatible(), {prior,result}=await f.close(); expect(result.check.ok).toBe(true);
  await setAdmission(f.site.root,run,"services");
  await grantService(f.site.root,{run,generation:readPauseGeneration(f.site.root)!,mode:"supervisor-v0",label:f.label,definitionSha256:f.sha});
  const journal={artifact:result.journal!,from:f.slotFor("b")};
  const replacement=evidence==="invalid" ? false as never : evidence==="null" ? null : evidence==="empty" ? replacementArtifact(f,[]) : undefined;
  const restored=await f.api.restoreExternal(f.site,prior,captureAt,journal,false,f.slotFor("c"),"compatible",undefined,replacement);
  expect(restored.ok).toBe(evidence!=="invalid"); expect(f.active.has(f.label)).toBe(evidence!=="invalid");
});

it.each(["null","empty","wrong-permit","wrong-mode","unknown-entry","wrong-prior","wrong-kind","wrong-id","duplicate","tampered","other-definition"] as const)("holds %s evidence without starting a changed service",async condition=>{
  const f=compatible(), {prior,result}=await f.close(); expect(result.check.ok).toBe(true);
  const changed=f.definition(f.label)+"\n", newSha=createHash("sha256").update(changed).digest("hex");
  const entry={kind:"systemd-service",id:f.label,priorSha256:f.sha,newSha256:newSha};
  const entries = condition==="empty" ? [] : condition==="unknown-entry" ? [entry,{...entry,id:"unknown.service"}] :
    condition==="wrong-prior" ? [{...entry,priorSha256:"f".repeat(64)}] :
    condition==="wrong-kind" ? [{...entry,kind:"systemd-timer"}] :
    condition==="wrong-id" ? [{...entry,id:"different.service"}] : condition==="duplicate" ? [entry,entry] : [entry];
  const ref=condition==="null" ? null : replacementArtifact(f,entries);
  if(condition==="tampered" && ref) replaceFixtureFile(join(f.site.runDir,run,ref.from.action,ref.from.slot,ref.artifact.name),"{}");
  replaceFixtureFile(f.file(f.label),condition==="other-definition" ? changed+"# different\n" : changed);
  await setAdmission(f.site.root,run,"services");
  const permitSha=condition==="wrong-permit" ? f.sha : condition==="other-definition" ? createHash("sha256").update(changed+"# different\n").digest("hex") : newSha;
  await grantService(f.site.root,{run,generation:readPauseGeneration(f.site.root)!,mode:condition==="wrong-mode" ? "supervisor" : "supervisor-v0",label:f.label,definitionSha256:permitSha});
  const before=f.effects.length, journal={artifact:result.journal!,from:f.slotFor("b")};
  expect((await f.api.restoreExternal(f.site,prior,captureAt,journal,false,f.slotFor("c"),"compatible",undefined,ref)).ok).toBe(false);
  expect(f.effects.slice(before)).toEqual([]); expect(f.active.has(f.label)).toBe(false);
});

it.each(["old-permit","new-permit"] as const)("uses the current prior digest for the %s when a replacement exists",async permit=>{
  const f=compatible(),{prior,result}=await f.close(); expect(result.check.ok).toBe(true);
  const newSha=createHash("sha256").update(f.definition(f.label)+"\n").digest("hex");
  const ref=replacementArtifact(f,[{kind:"systemd-service",id:f.label,priorSha256:f.sha,newSha256:newSha}]);
  await setAdmission(f.site.root,run,"services");
  await grantService(f.site.root,{run,generation:readPauseGeneration(f.site.root)!,mode:"supervisor-v0",label:f.label,definitionSha256:permit==="old-permit"?f.sha:newSha});
  const journal={artifact:result.journal!,from:f.slotFor("b")};
  expect((await f.api.restoreExternal(f.site,prior,captureAt,journal,false,f.slotFor("c"),"compatible",undefined,ref)).ok).toBe(permit==="old-permit");
  expect(f.active.has(f.label)).toBe(permit==="old-permit");
});

it("observes a lost service start reply and does not start twice with replacements",async()=>{
  const f=compatible(),{prior,result}=await f.close(); expect(result.check.ok).toBe(true);
  const changed=f.definition(f.label)+"\n", newSha=createHash("sha256").update(changed).digest("hex");
  const ref=replacementArtifact(f,[{kind:"systemd-service",id:f.label,priorSha256:f.sha,newSha256:newSha}]);
  replaceFixtureFile(f.file(f.label),changed);
  await setAdmission(f.site.root,run,"services");
  await grantService(f.site.root,{run,generation:readPauseGeneration(f.site.root)!,mode:"supervisor-v0",label:f.label,definitionSha256:newSha});
  const before=f.effects.length,journal={artifact:result.journal!,from:f.slotFor("b")};
  f.state.lostAfter=before+1;
  expect((await f.api.restoreExternal(f.site,prior,captureAt,journal,false,f.slotFor("c"),"compatible",undefined,ref)).ok).toBe(false);
  expect(f.active.has(f.label)).toBe(true); expect(f.effects.slice(before)).toEqual(["start"]);
  f.state.lostAfter=0;
  expect((await f.api.restoreExternal(f.site,prior,captureAt,journal,false,f.slotFor("d"),"compatible",undefined,ref)).ok).toBe(true);
  expect(f.effects.slice(before)).toEqual(["start"]); expect(f.active.has(f.extra)).toBe(false); expect(f.state.keep).toBe(false);
});

it.each(["extra-reference","extra-artifact","extra-location"] as const)("rejects %s before starting a service",async condition=>{
  const f=compatible(),{prior,result}=await f.close(); expect(result.check.ok).toBe(true);
  const ref=replacementArtifact(f,[]);
  const invalid=condition==="extra-reference" ? {...ref,other:true} : condition==="extra-artifact" ?
    {...ref,artifact:{...ref.artifact,other:true}} : {...ref,from:{...ref.from,other:true}};
  await setAdmission(f.site.root,run,"services");
  await grantService(f.site.root,{run,generation:readPauseGeneration(f.site.root)!,mode:"supervisor-v0",label:f.label,definitionSha256:f.sha});
  const before=f.effects.length,journal={artifact:result.journal!,from:f.slotFor("b")};
  expect((await f.api.restoreExternal(f.site,prior,captureAt,journal,false,f.slotFor("c"),"compatible",undefined,invalid)).ok).toBe(false);
  expect(f.effects.slice(before)).toEqual([]); expect(f.active.has(f.label)).toBe(false);
});

it("rejects a replacement when the inhibition generation has changed",async()=>{
  const f=compatible(),{prior,result}=await f.close(); expect(result.check.ok).toBe(true);
  const ref=replacementArtifact(f,[]), journal={artifact:result.journal!,from:f.slotFor("b")};
  await setAdmission(f.site.root,run,"normal");
  await setAdmission(f.site.root,run,"closed"); await setAdmission(f.site.root,run,"services");
  await grantService(f.site.root,{run,generation:readPauseGeneration(f.site.root)!,mode:"supervisor-v0",label:f.label,definitionSha256:f.sha});
  const before=f.effects.length;
  expect((await f.api.restoreExternal(f.site,prior,captureAt,journal,false,f.slotFor("c"),"compatible",undefined,ref)).ok).toBe(false);
  expect(f.effects.slice(before)).toEqual([]); expect([...f.active]).toEqual([]);
});

it("holds normal restoration when admission belongs to another run",async()=>{
  const f=compatible(),{prior,result}=await f.close(); expect(result.check.ok).toBe(true);
  const ref=replacementArtifact(f,[]), journal={artifact:result.journal!,from:f.slotFor("b")};
  await setAdmission(f.site.root,run,"normal");
  await setAdmission(f.site.root,"bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb","normal");
  const before=f.effects.length;
  expect((await f.api.restoreExternal(f.site,prior,captureAt,journal,true,f.slotFor("c"),"compatible",undefined,ref)).ok).toBe(false);
  expect(f.effects.slice(before)).toEqual([]); expect([...f.active]).toEqual([]); expect(f.state.keep).toBe(false);
});

it("holds strict terminal restoration when normal admission names another run",async()=>{
  const f=restarterFixture();
  Object.assign(f.inventory.entries[0],{id:"terminal-1",label:"terminal-1",kind:"terminal",session:piSessionId(1)});
  const prior=await f.apiControl.restarters(f.site,captureAt,"migration");
  await setAdmission(f.site.root,run,"closed");
  const journal=await inhibitFixture(f,prior,f.slotFor("b"));
  await setAdmission(f.site.root,run,"normal");
  await setAdmission(f.site.root,"bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb","normal");
  expect((await f.apiControl.restoreExternal(f.site,prior,captureAt,journal,true,f.slotFor("c"),"migration")).ok).toBe(false);
  expect(f.inventory.entries[0].recovery).toBe(false);
});

it("rejects an invalid terminal map before restoring any job",async()=>{
  const f=compatible(),{prior,result}=await f.close(); expect(result.check.ok).toBe(true);
  const ref=replacementArtifact(f,[]), journal={artifact:result.journal!,from:f.slotFor("b")};
  await setAdmission(f.site.root,run,"normal");
  const before=f.effects.length;
  expect((await f.api.restoreExternal(f.site,prior,captureAt,journal,true,f.slotFor("c"),"compatible",{unknown:"t2"},ref)).ok).toBe(false);
  expect(f.effects.slice(before)).toEqual([]); expect([...f.active]).toEqual([]); expect(f.state.keep).toBe(false);
});

it("holds a changed timer during services and restores it only after verification",async()=>{
  const f=compatible(),{prior,result}=await f.close(); expect(result.check.ok).toBe(true);
  const old=createHash("sha256").update(f.definition(f.extra)).digest("hex"), changed=f.definition(f.extra)+"\n";
  const next=createHash("sha256").update(changed).digest("hex");
  const ref=replacementArtifact(f,[{kind:"systemd-timer",id:f.extra,priorSha256:old,newSha256:next}]);
  replaceFixtureFile(f.file(f.extra),changed);
  await setAdmission(f.site.root,run,"services");
  await grantService(f.site.root,{run,generation:readPauseGeneration(f.site.root)!,mode:"supervisor-v0",label:f.label,definitionSha256:f.sha});
  const journal={artifact:result.journal!,from:f.slotFor("b")};
  expect((await f.api.restoreExternal(f.site,prior,captureAt,journal,false,f.slotFor("c"),"compatible",undefined,ref)).ok).toBe(true);
  expect(f.active.has(f.label)).toBe(true); expect(f.active.has(f.extra)).toBe(false); expect(f.state.keep).toBe(false);
  await revokePermits(f.site.root,run); await setAdmission(f.site.root,run,"normal");
  expect((await f.api.restoreExternal(f.site,prior,captureAt,journal,false,f.slotFor("d"),"compatible",undefined,ref)).ok).toBe(false);
  expect(f.active.has(f.extra)).toBe(false); expect(f.state.keep).toBe(false);
  expect((await f.api.restoreExternal(f.site,prior,captureAt,journal,true,f.slotFor("e"),"compatible",undefined,ref)).ok).toBe(true);
  expect(f.active.has(f.extra)).toBe(true); expect(f.state.keep).toBe(true);
});

it("holds if launchd does not finish startup within the readback budget",async()=>{
  fakeReadbackTime(); const f=compatible("darwin"), {result,restore}=await f.close(); expect(result.check.ok).toBe(true);
  await setAdmission(f.site.root,run,"normal"); f.state.scheduled=true;
  expect((await restore("c",true)).ok).toBe(false); expect(performance.now()).toBe(5000);
  f.state.scheduled=false;
  expect((await restore("d",true)).ok).toBe(true);
  expect(f.effects).toEqual(["keep-false","bootout","bootout","bootstrap","bootstrap","keep-true"]);
});
