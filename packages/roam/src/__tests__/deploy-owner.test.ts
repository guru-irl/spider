import { piSessionId } from "./deploy-session-fixture";
import {helperPins} from './deploy-helper-fixture';
import {bindCut,describeCutScope,readCut,retainCut,type Scope} from '../deploy-cut-approval';
import {spentApproval,spentDigest} from '../deploy-spent';
import {withProcessLock} from '@spider/herdr/sessions/registry';
import { workerPins, closeRun, openRun, transition, type FleetSpec } from "../fleet-record";
import childProcess, { execFile, spawn, type ChildProcess } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import fsPromises from "node:fs/promises";
import { existsSync, mkdtempSync, realpathSync } from "node:fs";
import { createRequire, syncBuiltinESMExports } from "node:module";
import { promisify } from "node:util";
import { createInterface } from "node:readline";
import { chmod, link, mkdir, readFile, readdir, rename, rm, symlink, unlink, writeFile } from "node:fs/promises";
import net, { createServer } from "node:net";
import { tmpdir, userInfo } from "node:os";
import { dirname, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { expect, onTestFinished, test, vi } from "vitest";
import { bindOwner, deployEnv, launchDeploy } from "../deploy-owner";
import { actionId, canonicalJson, deployPhases } from "../deploy-wire";

vi.mock("@spider/herdr/sessions/id-lock", async original => ({...await original<typeof import("@spider/herdr/sessions/id-lock")>(),localBootId:async () => "00000000-0000-4000-8000-000000000009"}));
const paths = vi.hoisted(() => ({ operator: "" }));
vi.mock("../package-layout", () => ({ roamingCliEntry: () => paths.operator }));
import { deployFakes, fixtureBuild } from "./deploy-fakes";
import { settledRestore } from "./restore-test-support";
import { processStartTime } from "../../../subagents/src/process-identity";

const run = "00000000-0000-4000-8000-000000000003";

test("owner binds the private active run and its working directory", async ({ onTestFinished }) => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "deploy-owner-")));
  const cwd = process.cwd();
  onTestFinished(async () => { process.chdir(cwd); await rm(root, { recursive: true, force: true }); });
  const fake = deployFakes();
  expect(fake.site.role).toBe("box");
  const dir = join(root, "roam", "deploy", "runs", run);
  await mkdir(dir, { recursive: true, mode: 0o700 });
  const active = join(root, "roam", "deploy", "active.json");
  await writeFile(active, JSON.stringify({ version: 1, run }), { mode: 0o600 });
  process.chdir(dir);
  await expect(bindOwner(root, run)).resolves.toBeUndefined();
  await writeFile(`${active}.new`,JSON.stringify({ version: 1, run: "00000000-0000-4000-8000-000000000004" }),{flag:"wx",mode:0o600}); await rename(`${active}.new`,active);
  await expect(bindOwner(root, run)).rejects.toThrow();
  await writeFile(`${active}.new`,JSON.stringify({version:1,run}),{flag:"wx",mode:0o600}); await rename(`${active}.new`,active);
  await chmod(dir,0o755);
  await expect(bindOwner(root,run)).rejects.toThrow();
  await chmod(dir,0o700);
  await link(active,`${active}.link`);
  await expect(bindOwner(root,run)).rejects.toThrow();
  await unlink(`${active}.link`);
  process.chdir(root);
  await expect(bindOwner(root,run)).rejects.toThrow();
});

test.each([2,3])("owner binding sees %i consecutive atomic replacements before fstat", async replacements => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "deploy-owner-"))), cwd = process.cwd();
  const dir = join(root,"roam","deploy","runs",run), active = join(root,"roam","deploy","active.json");
  onTestFinished(async () => {process.chdir(cwd); await rm(root,{recursive:true,force:true});});
  await mkdir(dir,{recursive:true,mode:0o700}); process.chdir(dir);
  await writeFile(active,"obsolete",{mode:0o600});
  const open = fsPromises.open.bind(fsPromises);
  const retired:fsPromises.FileHandle[] = [];
  let opens = 0, staleReads = 0;
  const spy = vi.spyOn(fsPromises,"open").mockImplementation(async (path,flags,mode) => {
    const handle = await open(path,flags,mode);
    if (path === active && ++opens <= replacements) {
      await writeFile(`${active}.next`,opens === replacements ? JSON.stringify({version:1,run}) : "obsolete",{flag:"wx",mode:0o600});
      await rename(`${active}.next`,active);
      retired.push(handle);
      vi.spyOn(handle,"readFile").mockImplementation(async () => {staleReads++; throw Error("read-retired-pointer");});
    }
    return handle;
  });
  syncBuiltinESMExports();
  onTestFinished(() => {spy.mockRestore(); syncBuiltinESMExports();});
  if (replacements === 2) await expect(bindOwner(root,run)).resolves.toBeUndefined();
  else await expect(bindOwner(root,run)).rejects.toThrow("deploy-pointer-replaced");
  expect(opens).toBe(3);
  expect(staleReads).toBe(0);
  expect(retired.map(file => file.fd)).toEqual(Array(replacements).fill(-1));
});

test.each(["hard link","mode","foreign owner","symlink","directory","different inode"])("owner binding refuses %s without reopening", async fault => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "deploy-owner-"))), cwd = process.cwd();
  const dir = join(root,"roam","deploy","runs",run), active = join(root,"roam","deploy","active.json");
  onTestFinished(async () => {process.chdir(cwd); await rm(root,{recursive:true,force:true});});
  await mkdir(dir,{recursive:true,mode:0o700}); process.chdir(dir);
  const bytes = JSON.stringify({version:1,run});
  await writeFile(active,bytes,{mode:0o600});
  if (fault === "hard link") await link(active,`${active}.alias`);
  if (fault === "mode") await chmod(active,0o644);
  if (fault === "symlink") {await rename(active,`${active}.target`); await symlink(`${active}.target`,active);}
  if (fault === "directory") {await unlink(active); await mkdir(active,{mode:0o700});}
  if (fault === "different inode") await writeFile(`${active}.next`,bytes,{mode:0o600});
  let opens = 0;
  const open = fsPromises.open.bind(fsPromises), stat = fsPromises.lstat.bind(fsPromises);
  const opening = vi.spyOn(fsPromises,"open").mockImplementation(async (path,flags,mode) => {
    if (path === active) opens++;
    const handle = await open(path,flags,mode);
    if (path === active && fault === "foreign owner") {
      const info = await handle.stat();
      vi.spyOn(handle,"stat").mockResolvedValueOnce(Object.assign(info,{uid:info.uid+1}));
    }
    return handle;
  });
  const checking = vi.spyOn(fsPromises,"lstat").mockImplementation((async (path,options) => {
    if (path === active && fault === "different inode" && opens === 1) await rename(`${active}.next`,active);
    return stat(path,options);
  }) as typeof fsPromises.lstat);
  syncBuiltinESMExports();
  onTestFinished(() => {opening.mockRestore(); checking.mockRestore(); syncBuiltinESMExports();});
  if (fault === "symlink") await expect(bindOwner(root,run)).rejects.toMatchObject({code:"ELOOP"});
  else await expect(bindOwner(root,run)).rejects.toThrow(fault === "different inode" ? "deploy-pointer-changed" : "unsafe-deploy-pointer");
  expect(opens).toBe(1);
});

test("test manager overrides stay inside the isolated site", async ({ onTestFinished }) => {
  const base = realpathSync(mkdtempSync(join(tmpdir(), "deploy-env-")));
  onTestFinished(async () => { vi.unstubAllEnvs(); await rm(base, { recursive: true, force: true }); });
  const checkout = join(base, "checkout"), isolated = join(checkout, ".spider", "scratch", "site");
  await mkdir(join(isolated,"roam"), { recursive: true, mode: 0o700 });
  const machine = deployFakes().site.machine, hub = "00000000-0000-4000-8000-000000000001";
  await writeFile(join(isolated,"roam","machine.json"),JSON.stringify({machineId:machine}),{mode:0o600});
  await writeFile(join(isolated,"roam","config.json"),JSON.stringify({enabled:true,role:"box",machineId:machine,hubMachineId:hub,coreUnit:"fixture.service"}),{mode:0o600});
  const launchctl = join(isolated, "launchctl"), systemctl = join(isolated, "systemctl");
  await writeFile(launchctl, "fixture", { mode: 0o700 });
  await writeFile(systemctl, "fixture", { mode: 0o700 });
  vi.stubEnv("SPIDER_TEST_FIXTURE_CHECKOUT", checkout);
  vi.stubEnv("SPIDER_TEST_ROAM_LAUNCHCTL", launchctl);
  vi.stubEnv("SPIDER_TEST_ROAM_SYSTEMCTL", systemctl);
  vi.stubEnv("HOME", isolated);
  vi.stubEnv("PATH", "/usr/bin:/bin");
  vi.stubEnv("LANG", "C");
  vi.stubEnv("UNRELATED_SECRET", "not-for-the-worker");
  const site = { ...deployFakes().site, root: isolated, agentDir: isolated, runDir: join(isolated, "runs") };
  const path = [dirname(process.execPath),"/usr/bin","/bin",...(process.platform === "darwin" ? ["/usr/sbin","/sbin"] : [])];
  expect(deployEnv(site)).toEqual({ HOME: userInfo().homedir, PATH: [...new Set(path)].join(":"), LANG: process.platform === "darwin" ? "en_US.UTF-8" : "C.UTF-8",
    SPIDER_TEST_FIXTURE_CHECKOUT: checkout, SPIDER_TEST_ROAM_LAUNCHCTL: launchctl, SPIDER_TEST_ROAM_SYSTEMCTL: systemctl });
  expect(() => deployEnv({ ...site, machine:hub })).toThrow();
  const executable = Object.getOwnPropertyDescriptor(process,"execPath")!;
  onTestFinished(() => {Object.defineProperty(process,"execPath",executable);});
  try {
    const bin=join(base,"node-bin");
    await mkdir(bin); await chmod(bin,0o777);
    await writeFile(join(bin,"node"),"fixture",{mode:0o700});
    Object.defineProperty(process,"execPath",{...executable,value:join(bin,"node")});
    expect(() => deployEnv(site)).toThrow("unsafe-deploy-environment");
    Object.defineProperty(process,"execPath",{...executable,value:"/unsafe:entry/node"});
    expect(() => deployEnv(site)).toThrow("unsafe-deploy-environment");
  } finally {Object.defineProperty(process,"execPath",executable);}
  vi.stubEnv("SPIDER_TEST_ROAM_LAUNCHCTL", join(base, "external"));
  expect(() => deployEnv(site)).toThrow();
  vi.stubEnv("SPIDER_TEST_ROAM_LAUNCHCTL", launchctl);
  await rename(join(isolated, "roam"), join(base, "roam"));
  vi.stubEnv("VITEST", "");
  expect(() => deployEnv({ ...site, root: base })).toThrow("unsafe-deploy-environment");
});

// The manager holds the actual child handle so cleanup waits for its exit.
async function launchFixture(onTestFinished:(fn:() => void|Promise<void>) => void) {
  const base = realpathSync(mkdtempSync(join(tmpdir(), "d-"))), previousOperator = paths.operator;
  const checkout = join(base, "c"), scratch = join(checkout, ".spider", "scratch");
  const root = join(scratch, "global"), home = join(scratch, "home"), bin = join(scratch, "bin");
  const source = join(scratch, "package"), cli = join(source, "dist", "roam", "cli.mjs");
  let child:ChildProcess | undefined, starter:ChildProcess | undefined;
  let ready:Promise<void> = Promise.resolve();
  const server = createServer(), coreOne = createServer(socket => socket.destroy()), coreTwo = createServer(socket => socket.destroy());
  onTestFinished(async () => {
    if (starter && starter.exitCode === null && starter.signalCode === null) { const exited = once(starter,"exit"); starter.kill("SIGKILL"); await exited; }
    if (child && child.exitCode === null && child.signalCode === null) {
      const exited = new Promise<void>(resolveExit => child!.once("exit", () => resolveExit()));
      child.kill("SIGTERM"); await exited;
    }
    for (const service of [server,coreOne,coreTwo]) if (service.listening) await new Promise<void>(resolveClose => service.close(() => resolveClose()));
    vi.unstubAllEnvs(); paths.operator = previousOperator;
    await rm(base, {recursive:true,force:true});
  });
  const modules = join(scratch,"node_modules");
  for (const dir of [root,home,bin,dirname(cli),join(root,"herdr"),join(root,"roam"),join(modules,"better-sqlite3"),join(modules,"bindings")]) await mkdir(dir,{recursive:true,mode:0o700});
  const hubId = "00000000-0000-4000-8000-000000000001";
  await writeFile(join(root,"roam","machine.json"),JSON.stringify({machineId:hubId}),{mode:0o600});
  await writeFile(join(root,"roam","config.json"),JSON.stringify({enabled:true,role:"hub",machineId:hubId,hubMachineId:hubId,coreUnit:"fixture.service"}),{mode:0o600});
  await writeFile(join(modules,"better-sqlite3","package.json"),JSON.stringify({name:"better-sqlite3",version:"1.0.0",main:"index.cjs",dependencies:{bindings:"1.0.0"}}),{mode:0o600});
  await writeFile(join(modules,"better-sqlite3","index.cjs"),"module.exports = require('bindings');",{mode:0o600});
  await writeFile(join(modules,"bindings","package.json"),JSON.stringify({name:"bindings",version:"1.0.0",main:"index.cjs"}),{mode:0o600});
  await writeFile(join(modules,"bindings","index.cjs"),"module.exports = 'fixture-dependency';",{mode:0o600});
  const pinnedSocket = join(scratch,"a.sock"), otherSocket = join(scratch,"b.sock"), hc = join(bin,"hc");
  const originalConnect = net.connect;
  const connectSpy = vi.spyOn(net,"connect").mockImplementation(((...args:Parameters<typeof net.connect>) => {
    if (typeof args[0] !== "string" || ![pinnedSocket,otherSocket].includes(args[0])) throw Error("fixture socket escaped");
    return originalConnect(...args);
  }) as typeof net.connect);
  syncBuiltinESMExports();
  onTestFinished(() => {connectSpy.mockRestore(); syncBuiltinESMExports();});
  const routeGuard = `import net from 'node:net';import {syncBuiltinESMExports as syncNet} from 'node:module';\nconst originalConnect=net.connect;net.connect=(...args)=>{if(!${JSON.stringify([pinnedSocket,otherSocket])}.includes(args[0]))throw Error('fixture socket escaped');return originalConnect(...args)};syncNet();\n`;
  await Promise.all([[coreOne,pinnedSocket],[coreTwo,otherSocket]].map(([server,path]) => new Promise<void>((ok,fail) => {
    const s = server as typeof coreOne; s.once("error",fail); s.listen(path as string,ok);
  })));
  const map = join(bin,"cores.json"), calls = join(bin,"calls.log");
  await writeFile(map,JSON.stringify({[pinnedSocket]:"core-one",[otherSocket]:"core-two"}),{mode:0o600});
  await writeFile(hc,`#!${process.execPath}\nimport {readFileSync,appendFileSync} from 'node:fs';\nconst socket=process.env.HC_SOCKET;appendFileSync(${JSON.stringify(calls)},socket+'\\n');const id=JSON.parse(readFileSync(${JSON.stringify(map)},'utf8'))[socket];process.stdout.write(JSON.stringify({version:'0.1.16',core:{id}}));\n`,{mode:0o700});
  await writeFile(join(root,"herdr","config.json"),JSON.stringify({mode:"core-only",core:{binary:hc,config:join(home,"core.toml")},agentDirectory:home,globalRoot:root,shellRc:join(home,"shellrc"),machines:[]}),{mode:0o600});
  const sourceModule = pathToFileURL(resolve("packages/roam/src/deploy-owner.ts")).href;
  const loader = `import {registerHooks} from 'node:module';\nimport {transformSync} from ${JSON.stringify(pathToFileURL(createRequire(import.meta.url).resolve('rolldown/utils')).href)};\nimport {readFileSync} from 'node:fs';\nregisterHooks({load(u,c,n){if(u.endsWith('?raw'))return {format:'module',source:'export default '+JSON.stringify(readFileSync(new URL(u),'utf8')),shortCircuit:true};if(u.endsWith('.ts'))return {format:'module',source:transformSync(u,readFileSync(new URL(u),'utf8')).code,shortCircuit:true};return n(u,c)},resolve(s,c,n){if(s==='./package-layout')return {url:${JSON.stringify(`data:text/javascript,export function roamingCliEntry(){return ${JSON.stringify(cli)}}`)},shortCircuit:true};try{return n(s,c)}catch(e){if(s.startsWith('./')||s.startsWith('../'))for(const t of [s.replace(/\\.js$/,'.ts'),s+'.ts',s+'/index.ts']){try{return n(t,c)}catch{}}throw e}}});\n`;
  const operator = `${loader}${routeGuard}import dependency from 'better-sqlite3';\nimport {existsSync,watch} from 'node:fs';\nimport {writeFile,readFile} from 'node:fs/promises';\nif(dependency!=='fixture-dependency')process.exit(2);\nconst {bindOwner,ownDeploy,ownerOperation}=await import(${JSON.stringify(sourceModule)});\nconst [a,b,op,id,flag,root]=process.argv.slice(2);\nif(a!=='roam'||b!=='deploy')process.exit(2);\nif(op==='--status'){const p=JSON.parse(await readFile(${JSON.stringify(join(root,"roam","deploy","active.json"))},'utf8'));process.exit(p.run===id?3:1)}\nif(op!=='--own'||flag!=='--root')process.exit(2);\nif(Object.keys(process.env).some(k=>k!=='__CF_USER_TEXT_ENCODING'))throw Error('owner environment not empty');\nObject.assign(process.env,${JSON.stringify({SPIDER_TEST_FIXTURE_CHECKOUT:checkout,SPIDER_TEST_ROAM_LAUNCHCTL:join(bin,"launchctl"),SPIDER_TEST_ROAM_SYSTEMCTL:join(bin,"systemctl"),HC_SOCKET:otherSocket})});\nif(existsSync(process.cwd()+'/gate'))await new Promise(ok=>{const check=()=>{if(!existsSync(process.cwd()+'/gate')){clearInterval(timer);watcher.close();ok()}};const watcher=watch(process.cwd(),check);const timer=setInterval(check,250);check()});\nawait bindOwner(root,id);\nif(existsSync(process.cwd()+'/cut-pin.json') && await ownerOperation(root,id)!=='migration')throw Error('wrong operation');\nawait ownDeploy(root,id,async dir=>{await writeFile(dir+'/observed-env.json',JSON.stringify(process.env),{mode:0o600});process.stdout.write('x'.repeat(1024*1024+1)+'\\nREADY\\n');const keep=setInterval(()=>{},1000);await new Promise(done=>process.once('SIGTERM',done));clearInterval(keep);});\n`;
  await writeFile(cli,operator,{mode:0o600});
  await writeFile(join(source,"package.json"),JSON.stringify({name:"fixture",dependencies:{"better-sqlite3":"1.0.0"}}),{mode:0o600});
  paths.operator = cli;
  const socket = join(base,"m.sock"), launchctl = join(bin,"launchctl"), systemctl = join(bin,"systemctl");
  const manager = `#!${process.execPath}\nimport {connect} from 'node:net';\nconst s=connect(${JSON.stringify(socket)});s.on('connect',()=>s.write(JSON.stringify(process.argv.slice(2))+'\\n'));s.on('data',d=>{if(d.toString()==='FIXTURE_ERROR')process.exitCode=1;else process.stdout.write(d)});s.on('end',()=>{});s.on('error',()=>process.exit(1));\n`;
  await writeFile(launchctl,manager,{mode:0o700}); await writeFile(systemctl,manager,{mode:0o700});
  let otherJob: string | undefined;
  let label = "", workDir = "", loaded = false, freeze = false, failBootstrap = false, badDomain = false, onPrint:(() => void)|undefined, onBootstrap:(() => void)|undefined;
  let afterAck:(() => void)|undefined, afterAckGate:Promise<void>|undefined, releaseAck:(() => void)|undefined;
  server.on("connection", client => {
    let input = "";
    client.on("data", chunk => { input += chunk.toString(); if (!input.includes("\n")) return;
      void (async () => {
        const args = JSON.parse(input) as string[];
        if (args[0] === "bootstrap") {
          if (failBootstrap) {failBootstrap = false; client.end("FIXTURE_ERROR"); return;}
          const plist = await readFile(args[2],"utf8");
          label = /<key>Label<\/key>\s*<string>([^<]+)<\/string>/.exec(plist)?.[1] ?? "";
          const work = /<key>WorkingDirectory<\/key>\s*<string>([^<]+)<\/string>/.exec(plist)?.[1] ?? "";
          workDir = work;
          const raw = /<key>ProgramArguments<\/key>\s*<array>([^]*?)<\/array>/.exec(plist)?.[1] ?? "";
          const argv = [...raw.matchAll(/<string>([^<]*)<\/string>/g)].map(row => row[1].replaceAll("&amp;","&"));
          if (!label || !work || argv.length !== 10 || argv[0] !== "/usr/bin/env" || argv[1] !== "-i" || argv[2] !== process.execPath || argv[3] !== join(work,"operator","dist","roam","cli.mjs") || argv[4] !== "roam" || argv[5] !== "deploy" || argv[6] !== "--own" || argv[8] !== "--root" || child && child.exitCode === null && child.signalCode === null) throw Error("unexpected manager request");
          if (freeze) {await writeFile(join(work,"gate"),"",{flag:"wx",mode:0o600}); freeze = false;}
          child = spawn(argv[0],argv.slice(1),{cwd:work,env:{NODE_OPTIONS:"--no-warnings",DYLD_OWNER_FIXTURE:"secret"},stdio:["ignore","pipe","pipe"]});
          loaded = true;
          const launched = child;
          ready = new Promise<void>((ok,fail) => {
            let tail = "";
            launched.stdout!.on("data",data => {tail = (tail+data.toString()).slice(-16); if (tail.includes("\nREADY\n")) ok();});
            launched.once("exit",() => fail(Error("fixture owner exited before drive")));
          });
          void ready.catch(() => {});
          child.stderr!.resume();
          await new Promise<void>((ok,fail) => {child!.once("spawn",ok);child!.once("error",fail);});
          const signal = onBootstrap; onBootstrap = undefined; signal?.();
          client.end(""); return;
        }
        if (args[0] === "print" && args[1] === `gui/${process.getuid!()}`) {
          client.end(badDomain ? "unavailable" : `${args[1]} = {\n services = {\n${loaded ? ` ${label} = {}\n` : ""} }\n}\n`); return;
        }
        if (otherJob && args[0] === "print" && args[1] === `gui/${process.getuid!()}/com.spider.deploy.${otherJob}`) {
          client.end(`${args[1]} = {\n state = running\n pid = ${process.pid}\n}\n`); return;
        }
        if (args[1] === `gui/${process.getuid!()}/${label}` && loaded && child) {
          if (args[0] === "print") {
            const signal = onPrint; onPrint = undefined; signal?.();
            if (afterAckGate && existsSync(join(workDir,"owner.json"))) {
              const ready = afterAck; afterAck = undefined; ready?.(); await afterAckGate;
            }
            const live = child.exitCode === null && child.signalCode === null;
            client.end(`${args[1]} = {\n state = ${live ? "running" : "not running"}\n${live ? ` pid = ${child.pid}\n` : ""}}\n`); return;
          }
          if (args[0] === "bootout" && (child.exitCode !== null || child.signalCode !== null)) {loaded = false; client.end(""); return;}
        }
        client.end("FIXTURE_ERROR");
      })().catch(() => client.end("FIXTURE_ERROR"));
    });
  });
  await new Promise<void>((ok,fail) => {server.once("error",fail);server.listen(socket,ok);});
  vi.stubEnv("SPIDER_TEST_FIXTURE_CHECKOUT",checkout); vi.stubEnv("SPIDER_TEST_ROAM_LAUNCHCTL",launchctl);
  vi.stubEnv("SPIDER_TEST_ROAM_SYSTEMCTL",systemctl); vi.stubEnv("HOME",home); vi.stubEnv("PATH","/usr/bin:/bin");
  vi.stubEnv("HC_SOCKET",pinnedSocket); vi.stubEnv("HC_TERMINAL_SOCKET","");
  const sha = "a".repeat(64), hub = "00000000-0000-4000-8000-000000000001";
  const release = {archiveSha256:sha,releaseSha256:sha,build:fixtureBuild.join("\n"),pi:"fixture",lockSha256:sha,readyAt:1,schema:14};
  const approval = {version:1 as const,attempt:"00000000-0000-4000-8000-000000000004",archiveSha256:sha,manifestSha256:sha,platformsSha256:sha,hub,peers:[],controller:piSessionId(1)};
  async function startFromParent():Promise<{run:string;cli:string}> {
    const starterFile = join(base,"starter.mjs");
    await writeFile(starterFile,`${loader}${routeGuard}const {launchDeploy}=await import(${JSON.stringify(sourceModule)});const result=await launchDeploy(${JSON.stringify(root)},${JSON.stringify({release,approval})});process.stdout.write(JSON.stringify(result)+'\\n');setInterval(()=>{},1000);`,{mode:0o600});
    starter = spawn(process.execPath,[starterFile],{env:{...process.env,NODE_OPTIONS:"--no-warnings",DYLD_OWNER_FIXTURE:"secret"},stdio:["ignore","pipe","pipe"]});
    let errors = "";
    starter.stderr!.on("data",data => {errors += data.toString();});
    const lines = createInterface({input:starter.stdout!});
    try {
      const result = await Promise.race([once(lines,"line").then(([line]) => line),once(starter,"exit").then(() => {throw Error(`fixture starter exited: ${errors}`);})]);
      return JSON.parse(result) as {run:string;cli:string};
    } finally {lines.close();}
  }
  async function killStarter():Promise<void> {
    if (!starter) throw Error("fixture starter missing");
    const exited = once(starter,"exit"); starter.kill("SIGKILL"); await exited;
  }
  const getChild = ():ChildProcess => {if (!child) throw Error("fixture owner missing"); return child;};
  return {root,source,modules,bin,pinnedSocket,otherSocket,map,calls,sha,hub,release,approval,coreOne,startFromParent,killStarter,getChild,
    waitReady:() => ready, getLabel:() => label, signalPrint:(fn:() => void) => {onPrint = fn;},
    freezeNext:(fn:() => void) => {freeze = true; onBootstrap = fn;},
    reportOtherJob:(id:string) => {otherJob = id;},
    failNextBootstrap:() => {failBootstrap = true;}, setBadDomain:(value:boolean) => {badDomain = value;},
    freezeAfterAck:(fn:() => void) => {afterAck = fn; afterAckGate = new Promise<void>(ok => {releaseAck = ok;});},
    releaseAck:() => {releaseAck?.(); afterAckGate = undefined;}};
}

test("the apply owner child acknowledges before the launcher releases the approval lock",async({onTestFinished})=>{
  const f=await launchFixture(onTestFinished),{hub,root,sha}=f,base=join(root,'roam/deploy'),dir=join(base,'runs',run);
  const release={...f.release,schema:15};
  const ids=[hub,...Array.from({length:7},(_,i)=>`00000000-0000-4000-8000-00000000001${i}`)];
  const peers=ids.slice(1).map((uuid,i)=>({uuid,core:`core-${i}`}));
  const approval={...f.approval,attempt:run,controller:piSessionId(1),peers};
  const machines=[{uuid:hub,core:'core-one'},...peers].map(({uuid:id,core})=>({id,core,build:sha}));
  const scope:Scope={machines,controller:piSessionId(1),router:piSessionId(2),command:sha,successor:null,helperManifestSha256:sha,
    helper:helperPins(ids,sha),policy:sha,release:sha,environment:'isolated',limits:Object.fromEntries(ids.map(id=>[id,{partBytes:1000,planBytes:2000}]))};
  const window={start:0,end:Number.MAX_SAFE_INTEGER},desc=describeCutScope(scope,window);
  for(const path of [dir,join(base,'approvals'),join(base,'approval-attempts')])await mkdir(path,{mode:0o700,recursive:true});
  const put=(file:string,value:unknown)=>writeFile(file,canonicalJson(value),{mode:0o600,flag:'wx'});
  const pending=join(base,'approvals',`${sha}.json`);await put(pending,approval);
  await withProcessLock(base,'approval',async()=>{
    const pin=await bindCut(root,approval,scope,window,'apply',{withApproval:(_r,_a,work)=>work({approval,release:sha,operation:'migration',
      scope:desc.scopeSha256,context:desc.contextSha256,environment:scope.environment,used:false}),checkSuccessor:async()=>{throw Error('unexpected successor');}});
    const cut=await readCut(root,approval,pin);await retainCut(root,approval,pin,run);await put(join(dir,'cut-pin.json'),{pin,cut});
    const spent=spentApproval(approval,{cut,scope:desc.scope,context:desc.context},spentDigest(ids),spentDigest(null));
    await put(join(base,'approval-attempts',`${run}.json`),spent);
    await unlink(pending);
    const started=await launchDeploy(root,{approval,release},spentDigest(spent));
    expect(started.run).toBe(run);
    const ack=JSON.parse(await readFile(join(dir,'owner.json'),'utf8'));
    expect(ack).toMatchObject({run,pid:f.getChild().pid});
    expect(existsSync(pending)).toBe(false);
  });
},30000);

test("one owner keeps running with a clean environment after the operator moves", async ({onTestFinished}) => {
  const f = await launchFixture(onTestFinished);
  const {root,source,modules,pinnedSocket,calls,release,approval} = f;
  await expect(launchDeploy(root,{release:{...release,build:"bad\nvalue"},approval})).rejects.toThrow("input-invalid");
  await expect(readFile(join(root,"roam","deploy","active.json"))).rejects.toMatchObject({code:"ENOENT"});
  expect(release.build).toBe(fixtureBuild.join("\n"));
  const bootstrapped = new Promise<void>(resolveBootstrap => {f.freezeNext(resolveBootstrap);});
  const starting = f.startFromParent();
  void starting.catch(() => {});
  await Promise.race([bootstrapped,starting.then(() => {throw Error("fixture started before gate");})]);
  const printed = new Promise<void>(resolvePrint => {f.signalPrint(resolvePrint);});
  const concurrent = launchDeploy(root,{release,approval});
  void concurrent.catch(() => {});
  await Promise.race([printed,concurrent.then(() => {throw Error("fixture skipped manager check");})]);
  const pending = JSON.parse(await readFile(join(root,"roam","deploy","active.json"),"utf8"));
  await unlink(join(root,"roam","deploy","runs",pending.run,"gate"));
  const [first, same] = await Promise.all([starting,concurrent]);
  expect(same).toEqual(first);
  await f.waitReady();
  expect(first.run).toBe(approval.attempt);
  const active = JSON.parse(await readFile(join(root,"roam","deploy","active.json"),"utf8"));
  expect(active.route).toEqual({socket:pinnedSocket,coreId:"core-one"});
  const checkedSockets = (await readFile(calls,"utf8")).trim().split("\n");
  expect(checkedSockets.length).toBeGreaterThanOrEqual(2);
  expect(new Set(checkedSockets)).toEqual(new Set([pinnedSocket]));
  await f.killStarter();
  expect(await launchDeploy(root,{release,approval})).toEqual(first);
  await expect(launchDeploy(root,{release,approval:{...approval,attempt:"00000000-0000-4000-8000-000000000005"}})).rejects.toThrow();
  const activeFile = join(root,"roam","deploy","active.json"), activeBytes = await readFile(activeFile);
  await writeFile(`${activeFile}.next`,JSON.stringify({...active,route:{...active.route,coreId:"core-two"}}),{flag:"wx",mode:0o600}); await rename(`${activeFile}.next`,activeFile);
  await expect(launchDeploy(root,{resume:first.run})).rejects.toThrow();
  await writeFile(`${activeFile}.next`,activeBytes,{flag:"wx",mode:0o600}); await rename(`${activeFile}.next`,activeFile);
  const dir = join(root,"roam","deploy","runs",first.run), ownerFile = join(dir,"owner.json");
  const validOwner = await readFile(ownerFile);
  expect(JSON.parse(validOwner.toString()).birth).toBe(processStartTime(f.getChild().pid!));
  const stale = {...JSON.parse(validOwner.toString()),birth:"stale-birth"};
  await writeFile(`${ownerFile}.next`,JSON.stringify(stale),{flag:"wx",mode:0o600}); await rename(`${ownerFile}.next`,ownerFile);
  await expect(launchDeploy(root,{resume:first.run})).rejects.toThrow();
  await writeFile(`${ownerFile}.next`,validOwner,{flag:"wx",mode:0o600}); await rename(`${ownerFile}.next`,ownerFile);
  await rename(source,`${source}-moved`);
  await rename(modules,`${modules}-moved`);
  const observed = JSON.parse(await readFile(join(dir,"observed-env.json"),"utf8"));
  expect(Object.keys(observed).sort()).toEqual(["HOME","LANG","PATH","SPIDER_TEST_FIXTURE_CHECKOUT","SPIDER_TEST_ROAM_LAUNCHCTL","SPIDER_TEST_ROAM_SYSTEMCTL"].sort());
  expect(observed.HOME).toBe(userInfo().homedir);
  expect(f.getLabel()).toBe(`com.spider.deploy.${first.run}`);
  const saved = join(dir,"operator","dist","roam","cli.mjs");
  await expect(promisify(execFile)(process.execPath,[saved,"roam","deploy","--status",first.run])).rejects.toMatchObject({code:3});
  expect((await readdir(join(root,"roam","deploy","runs"))).filter(name => /^[a-f0-9-]{36}$/.test(name))).toHaveLength(1);
  await expect(readFile(join(dir,"fleet.json"))).rejects.toMatchObject({code:"ENOENT"});
});

test("a saved owner restarts before spec creation and honors route holds", async ({onTestFinished}) => {
  const f = await launchFixture(onTestFinished), {root,source,modules,pinnedSocket,otherSocket,map,release,approval} = f;
  const first = await launchDeploy(root,{release,approval}); await f.waitReady();
  const dir = join(root,"roam","deploy","runs",first.run), saved = join(dir,"operator","dist","roam","cli.mjs");
  const validOwner = await readFile(join(dir,"owner.json"));
  await expect(readFile(join(dir,"fleet.json"))).rejects.toMatchObject({code:"ENOENT"});
  await rename(source,`${source}-moved`); await rename(modules,`${modules}-moved`);
  const old = f.getChild(); const oldExit = once(old,"exit"); old.kill("SIGTERM"); await oldExit;
  await writeFile(`${map}.next`,JSON.stringify({[pinnedSocket]:"changed-core",[otherSocket]:"core-two"}),{flag:"wx",mode:0o600}); await rename(`${map}.next`,map);
  await expect(launchDeploy(root,{resume:first.run})).rejects.toThrow("route-unavailable");
  expect(JSON.parse(await readFile(join(dir,"route-hold.json"),"utf8"))).toMatchObject({run:first.run,reason:"route-unavailable"});
  const refused = f.getChild();
  if (refused.exitCode === null && refused.signalCode === null) await once(refused,"exit");
  await writeFile(`${map}.next`,JSON.stringify({[pinnedSocket]:"core-one",[otherSocket]:"core-two"}),{flag:"wx",mode:0o600}); await rename(`${map}.next`,map);
  const ack = join(dir,"owner.json");
  const live = {...JSON.parse(validOwner.toString()),pid:process.pid,birth:processStartTime(process.pid)};
  await writeFile(`${ack}.next`,JSON.stringify(live),{flag:"wx",mode:0o600});
  await rename(`${ack}.next`,ack);
  await expect(launchDeploy(root,{resume:first.run})).rejects.toThrow("owner-unverified");
  expect(f.getChild()).toBe(refused);
  await writeFile(`${ack}.next`,JSON.stringify({...live,birth:"stale-birth"}),{flag:"wx",mode:0o600});
  await rename(`${ack}.next`,ack);
  const plist = join(dir,"owner.plist"), copy = join(dir,"other.plist");
  await writeFile(copy,await readFile(plist),{flag:"wx",mode:0o600}); await rename(plist,`${plist}.saved`); await symlink(copy,plist);
  await expect(launchDeploy(root,{resume:first.run})).rejects.toThrow();
  expect(f.getChild().pid).toBe(refused.pid);
  await unlink(plist); await rename(`${plist}.saved`,plist);
  const log = join(dir,"owner.log");
  await writeFile(`${log}.next`,Buffer.alloc(1024*1024-1),{flag:"wx",mode:0o600});
  await rename(`${log}.next`,log);
  const original = await readFile(saved);
  await writeFile(`${saved}.next`,Buffer.concat([original,Buffer.from("\n// changed\n")]),{flag:"wx",mode:0o600});
  await rename(`${saved}.next`,saved);
  await expect(launchDeploy(root,{resume:first.run})).rejects.toThrow();
  expect(f.getChild().pid).toBe(refused.pid);
  await writeFile(`${saved}.next`,original,{flag:"wx",mode:0o600});
  await rename(`${saved}.next`,saved);
  // Let the real successor publish its acknowledgement between open and fstat.
  let starting = false, retiredLinks: number | undefined;
  f.freezeNext(() => {starting = true;});
  const open = fsPromises.open.bind(fsPromises);
  const spy = vi.spyOn(fsPromises,"open").mockImplementation(async (path,flags,mode) => {
    const handle = await open(path,flags,mode);
    if (path === ack && starting) {
      starting = false;
      await unlink(join(dir,"gate"));
      await f.waitReady();
      retiredLinks = (await handle.stat()).nlink;
    }
    return handle;
  });
  syncBuiltinESMExports();
  onTestFinished(() => {spy.mockRestore(); syncBuiltinESMExports();});
  expect(await launchDeploy(root,{resume:first.run})).toEqual(first);
  await f.waitReady();
  expect(retiredLinks).toBe(0);
  expect(f.getChild().pid).not.toBe(old.pid);
  expect((await readFile(log)).length).toBe(1024*1024);
});

test("a starter observes a run that completes before its live check", async ({onTestFinished}) => {
  const f = await launchFixture(onTestFinished), printed = new Promise<void>(ok => {f.freezeAfterAck(ok);});
  const starting = launchDeploy(f.root,{release:f.release,approval:f.approval}); void starting.catch(() => {});
  onTestFinished(() => {f.releaseAck();});
  try {
    await Promise.race([printed,starting.then(() => {throw Error("fixture completed before gate");})]);
    await f.waitReady();
    const active = JSON.parse(await readFile(join(f.root,"roam","deploy","active.json"),"utf8"));
    const dir = join(f.root,"roam","deploy","runs",active.run), {hub,sha} = f;
    const spec:FleetSpec = {version:2,run:active.run,hub,readyAt:1,archiveSha256:sha,releaseSha256:sha,schema:14,build:fixtureBuild,runtime:"node",...workerPins(active.run,{[hub]:sha}),
      rosterSha256:sha,scopeSha256:sha,authoritySha256:sha,settings:{[hub]:sha},machines:[hub],homes:[],drainBudgetMs:120000};
    let fleet = await openRun(dir,spec);
    for (const step of deployPhases) {
      const effect = {target:hub,step,action:actionId(active.run,hub,step,fleet.specSha256,fleet.targets[0].history.length)};
      fleet = await transition(dir,fleet.revision,{...effect,kind:"intent"});
      fleet = await transition(dir,fleet.revision,{...effect,kind:"success",digest:sha});
    }
    await closeRun(fleet,"completed");
    const owner = f.getChild(), exited = once(owner,"exit"); owner.kill("SIGTERM"); await exited;
    f.releaseAck();
    expect((await starting).run).toBe(active.run);
  } finally {f.releaseAck(); await starting.catch(() => {});}
});

for (const schema of [14,15]) test(`terminal replay checks pinned schema ${schema}`, async ({onTestFinished}) => {
  const f = await launchFixture(onTestFinished);
  const {root,release,approval,hub,sha} = f;
  const first = await launchDeploy(root,{release,approval});
  await f.waitReady();
  const dir = join(root,"roam","deploy","runs",first.run);
  const owner = f.getChild(), exited = once(owner,"exit"); owner.kill("SIGTERM"); await exited;
  const spec:FleetSpec = {version:2,run:first.run,hub,readyAt:1,archiveSha256:sha,releaseSha256:sha,schema,build:fixtureBuild,runtime:"node",...workerPins(first.run,{[hub]:sha}),
    rosterSha256:sha,scopeSha256:sha,authoritySha256:sha,settings:{[hub]:sha},machines:[hub],homes:[],drainBudgetMs:120000};
  let fleet = await openRun(dir,spec);
  for (const step of deployPhases) {
    const action = actionId(first.run,hub,step,fleet.specSha256,fleet.targets[0].history.length);
    const effect = {target:hub,step,action};
    fleet = await transition(dir,fleet.revision,{...effect,kind:"intent"});
    fleet = await transition(dir,fleet.revision,{...effect,kind:"success",digest:sha});
  }
  await closeRun(fleet,"completed");
  if (schema === release.schema) expect(await launchDeploy(root,{release,approval})).toEqual(first);
  else await expect(launchDeploy(root,{release,approval})).rejects.toThrow("active-invalid");
  expect(f.getChild().pid).toBe(owner.pid);
});

test("a cancelled run needs a fresh approval attempt", async ({onTestFinished}) => {
  const f = await launchFixture(onTestFinished), {root,release,approval,hub,sha} = f;
  const first = await launchDeploy(root,{release,approval}); await f.waitReady();
  const owner = f.getChild(), exited = once(owner,"exit"); owner.kill("SIGTERM"); await exited;
  const dir = join(root,"roam","deploy","runs",first.run);
  const spec:FleetSpec = {version:2,run:first.run,hub,readyAt:1,archiveSha256:sha,releaseSha256:sha,schema:14,build:fixtureBuild,runtime:"node",...workerPins(first.run,{[hub]:sha}),
    rosterSha256:sha,scopeSha256:sha,authoritySha256:sha,settings:{[hub]:sha},machines:[hub],homes:[],drainBudgetMs:120000};
  let fleet = await openRun(dir,spec);
  for (const step of ["preflight","stage"] as const) {
    const effect = {target:hub,step,action:actionId(first.run,hub,step,fleet.specSha256,fleet.targets[0].history.length)};
    fleet = await transition(dir,fleet.revision,{...effect,kind:"intent"});
    fleet = await transition(dir,fleet.revision,{...effect,kind:"success",digest:sha});
  }
  const pause = {target:hub,step:"pause" as const,action:actionId(first.run,hub,"pause",fleet.specSha256,fleet.targets[0].history.length)};
  fleet = await transition(dir,fleet.revision,{...pause,kind:"intent"});
  fleet = await transition(dir,fleet.revision,{...pause,kind:"failed",reason:"busy"});
  const restored=await settledRestore(fleet,fleet.targets[0].history.at(-1)!,[]);
  fleet = await transition(dir,restored.run.revision,restored.event);
  for (const step of ["health","finish"] as const) {
    const effect = {target:hub,step,action:actionId(first.run,hub,step,fleet.specSha256,fleet.targets[0].history.length)};
    fleet = await transition(dir,fleet.revision,{...effect,kind:"intent"});
    fleet = await transition(dir,fleet.revision,{...effect,kind:"success",digest:sha});
  }
  await closeRun(fleet,"cancelled");
  await expect(launchDeploy(root,{release,approval})).rejects.toThrow("approval-consumed");
  const fresh = {...approval,attempt:"00000000-0000-4000-8000-000000000005"};
  const next = await launchDeploy(root,{release,approval:fresh}); await f.waitReady();
  expect(next.run).not.toBe(first.run);
  expect(f.getChild().pid).not.toBe(owner.pid);
});

test("a large approved cohort fits the active pointer", async ({onTestFinished}) => {
  const f = await launchFixture(onTestFinished);
  const peers = Array.from({length:240},(_,index) => ({uuid:`${(index+10).toString(16).padStart(8,"0")}-0000-4000-8000-000000000000`,core:"a".repeat(256)}));
  const approval = {...f.approval,peers};
  const started = await launchDeploy(f.root,{release:f.release,approval}); await f.waitReady();
  const bytes = await readFile(join(f.root,"roam","deploy","active.json"));
  expect(bytes.length).toBeGreaterThan(65536);
  expect(await launchDeploy(f.root,{resume:started.run})).toEqual(started);
});

test.each(["dist","dist/roam/cli.mjs"])("rejects writable operator input %s",async (item)=>{
  const f=await launchFixture(onTestFinished);
  await chmod(join(f.source,item),0o775);
  await expect(launchDeploy(f.root,{release:f.release,approval:f.approval})).rejects.toThrow("operator-source-invalid");
});

test("operator dependencies cannot come from NODE_PATH", async ({onTestFinished}) => {
  const f = await launchFixture(onTestFinished), external = join(f.root,"external-modules");
  const packageDir = join(f.modules,"better-sqlite3"), injected = "fixture-only-isolated-package";
  await mkdir(join(external,injected),{recursive:true,mode:0o700});
  await writeFile(join(external,injected,"package.json"),JSON.stringify({name:injected,version:"1.0.0"}),{mode:0o600});
  const manifest = join(packageDir,"package.json"), entry = join(packageDir,"index.cjs");
  await writeFile(`${manifest}.next`,JSON.stringify({name:"better-sqlite3",version:"1.0.0",main:"index.cjs",dependencies:{[injected]:"1.0.0"}}),{flag:"wx",mode:0o600}); await rename(`${manifest}.next`,manifest);
  await writeFile(`${entry}.next`,"module.exports = 'fixture-dependency';",{flag:"wx",mode:0o600}); await rename(`${entry}.next`,entry);
  vi.stubEnv("NODE_PATH",external);
  await expect(f.startFromParent()).rejects.toThrow("operator-dependency-missing");
});

test("copies an operator dependency whose name is also a Node builtin", async ({onTestFinished}) => {
  const f = await launchFixture(onTestFinished), packageDir = join(f.modules,"better-sqlite3"), shadow = join(f.modules,"buffer");
  await mkdir(shadow,{mode:0o700});
  await writeFile(join(shadow,"package.json"),JSON.stringify({name:"buffer",version:"5.7.1"}),{mode:0o600});
  const manifest = join(packageDir,"package.json");
  await writeFile(`${manifest}.next`,JSON.stringify({name:"better-sqlite3",version:"1.0.0",main:"index.cjs",dependencies:{bindings:"1.0.0",buffer:"^5.5.0"}}),{flag:"wx",mode:0o600}); await rename(`${manifest}.next`,manifest);
  const started = await launchDeploy(f.root,{release:f.release,approval:f.approval}); await f.waitReady();
  const copied = join(f.root,"roam","deploy","runs",started.run,"operator","node_modules","better-sqlite3","node_modules","buffer","package.json");
  expect(JSON.parse(await readFile(copied,"utf8"))).toEqual({name:"buffer",version:"5.7.1"});
});

test("a fresh attempt replaces a reservation whose owner never started", async ({onTestFinished}) => {
  const f = await launchFixture(onTestFinished), manifest = join(f.modules,"better-sqlite3","package.json"), original = await readFile(manifest);
  await writeFile(`${manifest}.next`,JSON.stringify({name:"better-sqlite3",version:"1.0.0",main:"index.cjs",dependencies:{bindings:"1.0.0",absent:"1.0.0"}}),{flag:"wx",mode:0o600}); await rename(`${manifest}.next`,manifest);
  await expect(launchDeploy(f.root,{release:f.release,approval:f.approval})).rejects.toThrow("operator-dependency-missing");
  await writeFile(`${manifest}.next`,original,{flag:"wx",mode:0o600}); await rename(`${manifest}.next`,manifest);
  const fresh = {...f.approval,attempt:"00000000-0000-4000-8000-000000000005"};
  const next = await launchDeploy(f.root,{release:f.release,approval:fresh}); await f.waitReady();
  expect(next.run).toBe(fresh.attempt);
});

test("owner identity checks ignore the caller's PATH", async ({onTestFinished}) => {
  const f = await launchFixture(onTestFinished), marker = join(f.bin,"ps-used");
  const spy = vi.spyOn(childProcess,"execFileSync"); syncBuiltinESMExports();
  onTestFinished(() => {spy.mockRestore(); syncBuiltinESMExports();});
  await writeFile(join(f.bin,"ps"),`#!${process.execPath}\nimport {writeFileSync} from 'node:fs';writeFileSync(${JSON.stringify(marker)},'called');console.log('forged');\n`,{mode:0o700});
  vi.stubEnv("PATH",f.bin);
  const started = await launchDeploy(f.root,{release:f.release,approval:f.approval}); await f.waitReady();
  expect(started.run).toBeTruthy();
  await expect(readFile(marker)).rejects.toMatchObject({code:"ENOENT"});
  if (process.platform === "darwin") {
    const probes = spy.mock.calls.filter(([file]) => file === "/bin/ps" || file === process.execPath);
    expect(probes.length).toBeGreaterThan(0);
    for (const [, , options] of probes) expect(Object.keys(options!.env!).sort()).toEqual(["HOME","LANG","PATH","SPIDER_TEST_FIXTURE_CHECKOUT","SPIDER_TEST_ROAM_LAUNCHCTL","SPIDER_TEST_ROAM_SYSTEMCTL"].sort());
  }
});

test("a recorded launch with no registered job can resume", async ({onTestFinished}) => {
  const f = await launchFixture(onTestFinished);
  f.failNextBootstrap();
  await expect(launchDeploy(f.root,{release:f.release,approval:f.approval})).rejects.toThrow();
  const active = JSON.parse(await readFile(join(f.root,"roam","deploy","active.json"),"utf8"));
  expect(active.phase).toBe("starting");
  f.setBadDomain(true);
  await expect(launchDeploy(f.root,{resume:active.run})).rejects.toThrow();
  f.setBadDomain(false);
  const resumed = await launchDeploy(f.root,{resume:active.run}); await f.waitReady();
  expect(resumed.run).toBe(active.run);
});

test("active reservation recovers after linking", async ({onTestFinished}) => {
  const f = await launchFixture(onTestFinished), original = fsPromises.unlink.bind(fsPromises);
  const spy = vi.spyOn(fsPromises,"unlink").mockImplementation(async path => {
    if (/active\.json\.[a-f0-9-]{36}\.new$/.test(String(path))) throw Error("interrupted-reservation");
    return original(path);
  });
  syncBuiltinESMExports();
  onTestFinished(() => {spy.mockRestore(); syncBuiltinESMExports();});
  await expect(launchDeploy(f.root,{release:f.release,approval:f.approval})).rejects.toThrow("interrupted-reservation");
  spy.mockRestore(); syncBuiltinESMExports();
  const active = JSON.parse(await readFile(join(f.root,"roam","deploy","active.json"),"utf8"));
  const resumed = await launchDeploy(f.root,{resume:active.run}); await f.waitReady();
  expect(resumed.run).toBe(active.run);
});

test("operator pin publication recovers after linking", async ({onTestFinished}) => {
  const f = await launchFixture(onTestFinished), original = fsPromises.unlink.bind(fsPromises);
  const spy = vi.spyOn(fsPromises,"unlink").mockImplementation(async path => {
    if (/operator-pin\.json\.[a-f0-9-]{36}\.new$/.test(String(path))) throw Error("interrupted-unlink");
    return original(path);
  });
  syncBuiltinESMExports();
  onTestFinished(() => {spy.mockRestore(); syncBuiltinESMExports();});
  await expect(launchDeploy(f.root,{release:f.release,approval:f.approval})).rejects.toThrow("interrupted-unlink");
  spy.mockRestore(); syncBuiltinESMExports();
  const active = JSON.parse(await readFile(join(f.root,"roam","deploy","active.json"),"utf8"));
  const dir = join(f.root,"roam","deploy","runs",active.run), foreign = join(dir,"foreign-link");
  await link(join(dir,"operator-pin.json"),foreign);
  await expect(launchDeploy(f.root,{resume:active.run})).rejects.toThrow("unsafe-deploy-pointer");
  expect((await readFile(foreign)).length).toBeGreaterThan(0);
  await unlink(foreign);
  const resumed = await launchDeploy(f.root,{resume:active.run}); await f.waitReady();
  expect(resumed.run).toBe(active.run);
});

test("operator publication recovers with identical orphan copies", async ({onTestFinished}) => {
  const f = await launchFixture(onTestFinished), original = fsPromises.rename.bind(fsPromises);
  const spy = vi.spyOn(fsPromises,"rename").mockImplementation(async (from,to) => {
    if (String(from).includes("/operator-") && String(to).endsWith("/operator")) throw Error("interrupted-copy");
    return original(from,to);
  });
  syncBuiltinESMExports();
  onTestFinished(() => {spy.mockRestore(); syncBuiltinESMExports();});
  await expect(launchDeploy(f.root,{release:f.release,approval:f.approval})).rejects.toThrow("interrupted-copy");
  spy.mockRestore(); syncBuiltinESMExports();
  const active = JSON.parse(await readFile(join(f.root,"roam","deploy","active.json"),"utf8"));
  const dir = join(f.root,"roam","deploy","runs",active.run);
  const staged = (await readdir(dir)).filter(name => /^operator-[a-f0-9-]{36}\.new$/.test(name));
  expect(staged).toHaveLength(1);
  await fsPromises.cp(join(dir,staged[0]),join(dir,"operator-00000000-0000-4000-8000-000000000008.new"),{recursive:true});
  const resumed = await launchDeploy(f.root,{release:f.release,approval:f.approval}); await f.waitReady();
  expect(resumed.run).toBe(active.run);
});

test("a slow operator copy does not hold the reservation lock", async ({onTestFinished}) => {
  const f = await launchFixture(onTestFinished);
  let release!:() => void, entered!:() => void;
  const gate = new Promise<void>(resolveGate => {release = resolveGate;});
  const copying = new Promise<void>(resolveCopy => {entered = resolveCopy;});
  const original = fsPromises.copyFile.bind(fsPromises);
  let first = true;
  const spy = vi.spyOn(fsPromises,"copyFile").mockImplementation(async (...args) => {
    if (first) {first = false; entered(); await gate;}
    return original(...args);
  });
  syncBuiltinESMExports();
  let pending:Promise<{run:string;cli:string}>|undefined;
  onTestFinished(async () => {release(); await pending?.catch(() => {}); spy.mockRestore(); syncBuiltinESMExports();});
  try {
    pending = launchDeploy(f.root,{release:f.release,approval:f.approval});
    void pending.catch(() => {});
    await copying;
    await expect(launchDeploy(f.root,{release:f.release,approval:{...f.approval,attempt:"00000000-0000-4000-8000-000000000005"}})).rejects.toThrow("active-run-exists");
  } finally {release(); await pending?.catch(() => {}); spy.mockRestore(); syncBuiltinESMExports();}
});

test("a missing pinned core holds the run without driving", async ({onTestFinished}) => {
  const f = await launchFixture(onTestFinished);
  const first = await launchDeploy(f.root,{release:f.release,approval:f.approval});
  await f.waitReady();
  const dir = join(f.root,"roam","deploy","runs",first.run);
  const owner = f.getChild(), exited = once(owner,"exit"); owner.kill("SIGTERM"); await exited;
  const before = await readFile(join(dir,"observed-env.json"));
  await new Promise<void>(resolveClose => f.coreOne.close(() => resolveClose()));
  await expect(launchDeploy(f.root,{resume:first.run})).rejects.toThrow("route-unavailable");
  expect(JSON.parse(await readFile(join(dir,"route-hold.json"),"utf8"))).toMatchObject({run:first.run,reason:"route-unavailable"});
  expect(await readFile(join(dir,"observed-env.json"))).toEqual(before);
});

for (const reason of ["owner-unverified", "node-changed"]) test(`a manual owner cannot acknowledge a run: ${reason}`, async ({onTestFinished}) => {
  const f = await launchFixture(onTestFinished);
  f.failNextBootstrap();
  await expect(launchDeploy(f.root,{release:f.release,approval:f.approval})).rejects.toThrow();
  const {run,phase} = JSON.parse(await readFile(join(f.root,"roam","deploy","active.json"),"utf8"));
  expect(phase).toBe("starting");
  const dir = join(f.root,"roam","deploy","runs",run);
  f.reportOtherJob(run);
  // If the identity check regresses, stop at the independent route check.
  await new Promise<void>(done => f.coreOne.close(() => done()));
  if (reason === "node-changed") {
    const file = join(dir,"operator-pin.json"), node = join(f.bin,"hc");
    const pin = JSON.parse(await readFile(file,"utf8"));
    const nodeSha256 = createHash("sha256").update(await readFile(node)).digest("hex");
    await writeFile(`${file}.new`,JSON.stringify({...pin,node,nodeSha256}),{flag:"wx",mode:0o600});
    await rename(`${file}.new`,file);
  }
  const owner = promisify(execFile)(process.execPath,[join(dir,"operator","dist","roam","cli.mjs"),
    "roam","deploy","--own",run,"--root",f.root],{cwd:dir,env:{}});
  await expect(owner).rejects.toMatchObject({stderr:expect.stringContaining(`Error: ${reason}`)});
  expect(existsSync(join(dir,"owner.json"))).toBe(false);
});
