import { piSessionId } from "./deploy-session-fixture";
import {nativeFixture} from './deploy-native-fixture';
import {idleRestarters} from './deploy-restarter-fixture';
import { ddFlags, syncVersion } from "../transport";
import { createHash } from "node:crypto";
import { mkdtempSync, realpathSync } from "node:fs";
import { mkdir, open, readFile, rename, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { createServer } from "node:net";
import { dirname, join } from "node:path";
import { expect, test, vi } from "vitest";
import * as owner from "../deploy-owner";
import { actionId, canonicalJson, encodeReceipt, encodeRequest, jobArgv, type Request, type Stage } from "../deploy-wire";
import * as compose from "../deploy-compose";
import * as stages from "../deploy-stage";
import { workerPins } from "../fleet-record";
import { parseSnapshot } from "../deploy-wire";
import { snapshotSite, openDeployRoute } from "../deploy-route";
import { deployFakes, fixtureBuild } from "./deploy-fakes";

const run = "00000000-0000-4000-8000-000000000003";
const other = "00000000-0000-4000-8000-000000000004";
const sha = "a".repeat(64);
const fixture = vi.hoisted(() => ({ channel: undefined as unknown, actualOpen:undefined as unknown,
  rpc:undefined as undefined|((...args:unknown[])=>Promise<unknown>),
  argvClient:undefined as unknown, result:undefined as undefined|((...args:unknown[])=>Promise<unknown>) }));
vi.mock("@spider/herdr/client/hc", async importOriginal => {
  const actual = await importOriginal<typeof import("@spider/herdr/client/hc")>();
  return {...actual,invokeCli:async (...args:Parameters<typeof actual.invokeCli>) => fixture.rpc ? fixture.rpc(...args) : actual.invokeCli(...args)};
});
vi.mock("@spider/herdr/client/argv-client", async importOriginal => {
  const actual = await importOriginal<typeof import("@spider/herdr/client/argv-client")>();
  return {...actual,createArgvClient:(...args:Parameters<typeof actual.createArgvClient>) => fixture.argvClient ?? actual.createArgvClient(...args)};
});
vi.mock("@spider/herdr/client/bytes", async importOriginal => {
  const actual = await importOriginal<typeof import("@spider/herdr/client/bytes")>();
  return {...actual,invokeExecResult:async (...args:Parameters<typeof actual.invokeExecResult>) => fixture.result ? fixture.result(...args) : actual.invokeExecResult(...args)};
});
vi.mock("../transport", async importOriginal => {
  const actual = await importOriginal<typeof import("../transport")>();
  fixture.actualOpen = actual.openDeployChannel;
  return {...actual,openDeployChannel:async () => fixture.channel};
});

test("reads only the route bound to the active run", async ({ onTestFinished }) => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "deploy-route-")));
  onTestFinished(async () => { await rm(root, { recursive: true, force: true }); });
  const dir = join(root, "roam", "deploy");
  await mkdir(dir, { recursive: true, mode: 0o700 });
  const input = {
    release: { archiveSha256: sha, releaseSha256: sha, build: fixtureBuild.join("\n"), pi: "fixture", lockSha256: sha, readyAt: 1, schema: 14 },
    approval: { version: 1, attempt: other, archiveSha256: sha, manifestSha256: sha, platformsSha256: sha,
      hub: "00000000-0000-4000-8000-000000000001", peers: [], controller: piSessionId(1) },
  };
  const route = { socket: join(root, "fixture.sock"), coreId: "core-one" };
  const active = { version: 1, run, inputSha256: createHash("sha256").update(canonicalJson({ input, route })).digest("hex"),
    input, route, phase: "reserved", startedAt: 1 };
  const file = join(dir, "active.json");
  await writeFile(file, canonicalJson(active), { mode: 0o600 });
  expect(deployFakes().site.role).toBe("box");
  const readRoute = (Reflect.get(owner, "readRoute") ?? (async () => { throw Error("missing route reader"); })) as
    (root: string, run: string) => Promise<{ socket: string; coreId: string }>;
  await expect(readRoute(root, run)).resolves.toEqual(route);
  await expect(readRoute(root, other)).rejects.toThrow();
  await writeFile(`${file}.new`, canonicalJson({ ...active, route: { ...route, coreId: "changed" } }), { mode: 0o600, flag: "wx" });
  await rename(`${file}.new`, file);
  await expect(readRoute(root, run)).rejects.toThrow();
});

test.for(["/box/$(touch harmless)","/box/a=b"])("the enrolled channel enforces the launch and command rules at %s", async (globalRoot,{ onTestFinished }) => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "deploy-core-"))), socket = join(root,"s.sock"), server = createServer();
  onTestFinished(async () => {
    fixture.rpc = undefined; fixture.argvClient = undefined; fixture.result = undefined;
    if (server.listening) await new Promise<void>(done => server.close(() => done()));
    await rm(root,{recursive:true,force:true});
  });
  await new Promise<void>((done,reject) => {server.once("error",reject); server.listen(socket,done);});
  await mkdir(join(root,"roam","deploy"),{recursive:true,mode:0o700});
  const input = {release:{archiveSha256:sha,releaseSha256:sha,build:fixtureBuild.join("\n"),pi:"fixture",lockSha256:sha,readyAt:1,schema:14},
    approval:{version:1,attempt:other,archiveSha256:sha,manifestSha256:sha,platformsSha256:sha,hub:"00000000-0000-4000-8000-000000000001",peers:[],controller:piSessionId(1)}};
  const pinned = {socket,coreId:"hub-core"}, active = {version:1,run,inputSha256:createHash("sha256").update(canonicalJson({input,route:pinned})).digest("hex"),
    input,route:pinned,phase:"reserved",startedAt:1};
  await writeFile(join(root,"roam","deploy","active.json"),canonicalJson(active),{mode:0o600});
  const peer = {machineId:deployFakes().site.machine,alias:"box.invalid",node:"/bin/node",pi:"/bin/pi",cli:"/old/cli",core:"/bin/hc",globalRoot};
  const hub = "00000000-0000-4000-8000-000000000001";
  const config = {enabled:true,role:"hub",machineId:hub,hubMachineId:hub,coreUnit:"fixture.service",peers:[peer]}, configPath = join(root,"roam","config.json");
  await writeFile(configPath,JSON.stringify(config),{mode:0o600});
  await writeFile(join(root,"roam","machine.json"),JSON.stringify({machineId:hub}),{mode:0o600});
  const action = actionId(run,peer.machineId,"preflight",sha,0);
  let procUid = 1000, remote = "box-core", commands = 0, launches = 0, driftOnRun = false, truncated = false, terminalReason = "exited", statError = "No such file or directory";
  fixture.rpc = async (...args) => {
    const argv = args[1] as string[], env = args[2] as NodeJS.ProcessEnv;
    expect(env.HC_SOCKET).toBe(socket);
    if (argv[0] === "server") return {version:"0.1.16",core:{id:"hub-core"}};
    if (argv[0] === "machine") return {machines:[{name:peer.alias,id:remote,state:"connected"}]};
    if (argv[0] === "file" && argv[1] === "write") return {path:argv.at(-1),bytes:(args[4] as Buffer).length};
    if (argv[0] === "file" && argv[1] === "read") {
      const path = argv.at(-1);
      const text = path?.endsWith("boot_id") ? `${other}\n` : path === "/proc/42/stat" ? `42 (node) R ${Array(18).fill("0").join(" ")} 123\n` : JSON.stringify({machineId:peer.machineId});
      return {text,first:1,last:1,lines:truncated ? 2 : 1};
    }
    if (argv[0] === "ls") {
      expect(argv).toContain("--all");
      expect(argv).toContain(`spider.operation=${action}`); expect(argv).toContain("spider.slot=act");
      return {terminals:[{address:`${peer.alias}/t1`,state:"finished",exit_code:0}]};
    }
    if (argv[0] === "get") return {address:`${peer.alias}/t1`,state:"finished",exit_code:0,signal:null,reason:terminalReason,
      labels:{"spider.operation":action,"spider.machine":peer.machineId,"spider.run":run,"spider.slot":"act"}};
    if (argv[0] === "exec" && argv.includes("--json")) return {code:1,signal:null,stdout:"",truncated:false,timed_out:false,
      stderr:Buffer.from(`/usr/bin/stat: cannot statx 'nonce': ${statError}\n`).toString("base64")};
    throw Error("unexpected rpc");
  };
  fixture.argvClient = {run:async (_on:string,argv:readonly string[]) => {
    launches++; expect(argv.slice(0,2)).toEqual(["/usr/bin/env","-i"]);
    expect(argv.some(arg => arg.includes("NODE_OPTIONS=") || arg.includes("LD_PRELOAD="))).toBe(false);
    if (driftOnRun) remote = "replacement-core"; return {terminal:"fixture"};
  },exec:async () => {throw Error("unexpected exec");}};
  const chunks:{maxStdout:number;stdin?:Buffer}[] = [];
  fixture.result = async (...args) => {
    commands++;
    const argv = args[1] as string[], options = args[3] as {maxStdout:number;stdin?:Buffer};
    expect(argv.slice(argv.indexOf("--")+1,argv.indexOf("--")+3)).toEqual(["/usr/bin/env","-i"]);
    if (argv.includes("count=0")) {
      expect(options.maxStdout).toBe(4096);
      expect(options.stdin).toBeUndefined();
      return {exit:0,signal:null,stdout:Buffer.alloc(0)};
    }
    const ddRead = argv.includes("iflag=skip_bytes,count_bytes"), ddWrite = argv.includes("oflag=append");
    if (ddRead || ddWrite) chunks.push({maxStdout:options.maxStdout,stdin:options.stdin});
    else expect(options.maxStdout).toBe(argv.at(-1) === "/proc/42" ? 4096 : 65_536);
    if (ddWrite) expect(argv).toContain("--stdin");
    return {exit:0,signal:null,stdout:ddRead ? Buffer.from("test") : argv.at(-1) === "/proc/42" ? Buffer.from(`1000:41c0:1:0:1:1\n${procUid}:416d:1:0:1:2\n`) : Buffer.alloc(0)};
  };
  const open = fixture.actualOpen as typeof import("../transport").openDeployChannel;
  const policy = {role:"hub",machineId:"00000000-0000-4000-8000-000000000001",peers:[peer]} as unknown as import("../contracts").RoamConfig;
  const channel = await open({binary:"/bin/hc",env:{HC_SOCKET:"/wrong/socket",NODE_OPTIONS:"--require=/bad",LD_PRELOAD:"/bad"},enrolled:[peer],policy},peer,
    {local:"hub-core",remote:"box-core"},{root,run});
  const command = ["/usr/bin/stat","-c","%u:%f:%h:%s:%d:%i","--","/proc/self/.",peer.globalRoot];
  await channel.runShort(command);
  await channel.runShort(syncVersion);
  await channel.runShort(ddFlags);
  await channel.runShort(["/usr/bin/stat","-f","-c","%i:%a:%S","--",peer.globalRoot]);
  await expect(channel.runShort(["/usr/bin/stat","-f","-c","%i:%a:%S","--","/other"])).rejects.toThrow();
  await expect(channel.runShort([...ddFlags,"of=/other"])).rejects.toThrow();
  expect(await channel.terminal(action,"act")).toEqual({exit:0,signal:null});
  terminalReason = "holder_lost"; expect(await channel.terminal(action,"act")).toBeNull(); terminalReason = "exited";
  expect(await channel.running(42,"linux:123")).toBe(true);
  expect(await channel.running(42,"linux:124")).toBe(false);
  const slot = `${peer.globalRoot}/roam/deploy/runs/${run}/${action}/in`, path = `${slot}/pack.bin`;
  expect((await channel.runShort(["/bin/dd",`if=${path}`,"iflag=skip_bytes,count_bytes","skip=0","count=4","bs=1M"])).stdout.toString()).toBe("test");
  await channel.runShort(["/bin/mkdir","-m","700",slot]);
  await channel.write(path,Buffer.alloc(0));
  await channel.runShort(["/bin/dd",`of=${path}`,"oflag=append","conv=notrunc","bs=1M"],Buffer.from("test"));
  await expect(channel.runShort(["/bin/chmod","600",`${slot}/other.bin`])).rejects.toThrow();
  expect(chunks).toEqual([{maxStdout:5},{maxStdout:4096,stdin:Buffer.from("test")}]);
  const denied = {code:"invalid-argv"};
  await expect(channel.runShort(["/bin/mkdir","-m","700",`${peer.globalRoot}/other`])).rejects.toMatchObject(denied);
  await expect(channel.runShort(["/bin/dd",`if=${path}`,"iflag=skip_bytes,count_bytes","skip=0","count=4194305","bs=1M"])).rejects.toMatchObject(denied);
  await expect(channel.runShort(["/bin/dd",`of=${path}`,"oflag=append","conv=notrunc","bs=1M"],Buffer.alloc(4*1024*1024+1))).rejects.toMatchObject(denied);
  const probeSlot = `${peer.globalRoot}/roam/preflight/${run}/${peer.machineId}`, nonce = `${probeSlot}/nonce`;
  await channel.runShort(["/bin/mkdir","-m","700",probeSlot]);
  await channel.write(nonce,Buffer.alloc(32,255));
  await expect(channel.runShort(["/bin/rm","--",`${probeSlot}/other`])).rejects.toThrow();
  await channel.runShort(["/bin/rm","--",nonce]);
  expect(await channel.statAbsent(nonce)).toBe(true);
  statError = "Permission denied";
  expect(await channel.statAbsent(nonce)).toBe(false);
  expect(commands).toBe(11);
  truncated = true;
  await expect(channel.runShort(command)).rejects.toThrow();
  expect(commands).toBe(11);
  truncated = false;
  await writeFile(`${configPath}.new`,JSON.stringify({...config,peers:[]}),{mode:0o600,flag:"wx"}); await rename(`${configPath}.new`,configPath);
  await expect(channel.runShort(command)).rejects.toThrow();
  expect(commands).toBe(11);
  await writeFile(`${configPath}.new`,JSON.stringify(config),{mode:0o600,flag:"wx"}); await rename(`${configPath}.new`,configPath);
  const policyFile = Buffer.from(JSON.stringify({version:1,hubMachineId:hub,peers:[{peer,coreId:"different-core"}]}));
  await writeFile(join(root,"roam","peer-policy.json"),policyFile,{mode:0o600});
  await writeFile(`${configPath}.new`,JSON.stringify({...config,peerPolicySha256:createHash("sha256").update(policyFile).digest("hex")}),{mode:0o600,flag:"wx"});
  await rename(`${configPath}.new`,configPath);
  await expect(channel.runShort(command)).rejects.toThrow();
  expect(commands).toBe(11);
  await writeFile(`${configPath}.new`,JSON.stringify(config),{mode:0o600,flag:"wx"}); await rename(`${configPath}.new`,configPath);
  const activeFile = join(root,"roam","deploy","active.json");
  const changed = {...pinned,coreId:"replacement"};
  const inputSha256 = createHash("sha256").update(canonicalJson({input,route:changed})).digest("hex");
  await writeFile(`${activeFile}.new`,canonicalJson({...active,route:changed,inputSha256}),{mode:0o600,flag:"wx"}); await rename(`${activeFile}.new`,activeFile);
  await expect(channel.runShort(command)).rejects.toThrow();
  expect(commands).toBe(11);
  await writeFile(`${activeFile}.new`,canonicalJson(active),{mode:0o600,flag:"wx"}); await rename(`${activeFile}.new`,activeFile);
  const act = `${peer.globalRoot}/roam/deploy/runs/${run}/${action}/act`;
  const q:Request = {version:1,run,target:peer.machineId,action,parent:run,ordinal:0,revision:1,intentAt:1,step:"preflight",verb:"preflight",
    role:"act",nonce:other,specSha256:sha,inputsSha256:null, workerSha256:sha,input:{name:"spec.json",sha256:sha,bytes:1}};
  const entry = `${peer.globalRoot}/roam/deploy/staged/${sha}/package/dist/roam/cli.mjs`;
  const launch = ["/usr/bin/env","-i",...jobArgv("/bin/node","/entry",q,peer.globalRoot,"act")];
  launch[3] = entry;
  await expect(channel.run(launch,action)).rejects.toMatchObject(denied);
  await channel.runShort(["/bin/mkdir","-m","700",act]);
  await expect(channel.run(launch,action)).rejects.toMatchObject(denied);
  for (const name of ["request.json","started.json","receipt.json"]) {
    const file = `${act}/${name}`;
    await channel.write(file,name === "request.json" ? encodeRequest(q) : Buffer.alloc(0));
    await expect(channel.runShort(["/bin/dd",`of=${file}`,"oflag=append","conv=notrunc","bs=1M"],Buffer.from("test"))).rejects.toMatchObject(denied);
  }
  procUid = 1001;
  expect(await channel.running(42,"linux:123")).toBe(false);
  if (globalRoot.includes("=")) {
    await expect(channel.run(launch,action)).rejects.toMatchObject(denied);
    expect(launches).toBe(0);
    return;
  }
  await expect(channel.run(launch.map(arg => arg === "/bin/node" ? "/bin/a=b" : arg),action)).rejects.toMatchObject(denied);
  const observation = {...q,role:"observe" as const,nonce:hub}, readSlot = `observe-${hub.replaceAll("-","")}`;
  const readDir = `${peer.globalRoot}/roam/deploy/runs/${run}/${action}/${readSlot}`;
  await channel.runShort(["/bin/mkdir","-m","700",readDir]);
  await channel.write(`${readDir}/request.json`,encodeRequest(observation));
  const observe = ["/usr/bin/env","-i",...jobArgv("/bin/node",entry,observation,peer.globalRoot,readSlot)];
  await channel.run(observe,action);
  await expect(channel.run(observe,action)).rejects.toMatchObject(denied);
  expect(launches).toBe(1);
  driftOnRun = true;
  await expect(channel.run(launch,action)).rejects.toThrow();
  await expect(channel.run(launch,action)).rejects.toThrow();
  expect(launches).toBe(2);
  await expect(channel.runShort(command)).rejects.toThrow();
  expect(commands).toBe(14);
});

type Event = { kind:string; argv?:readonly string[]; path?:string; bytes?:number };
async function harness(onTestFinished:(fn:()=>void)=>void,root="/synthetic",ownerRoot="/fixture/root") {
  const baseSite = deployFakes().site, site = {...baseSite,root,agentDir:`${root}/agent`,runDir:`${root}/roam/deploy/runs`}, target = site.machine;
  const peer = {machineId:target,alias:"box.invalid",node:"/bin/node",pi:"/bin/pi",cli:"/old/cli",core:"/bin/hc",globalRoot:site.root};
  const input = {name:"spec.json",sha256:sha,bytes:1}, action = actionId(run,target,"preflight",sha,0);
  const q:Request = {version:1,run,target,action,parent:run,ordinal:0,revision:1,intentAt:1,step:"preflight",verb:"preflight",role:"act",
    nonce:other,specSha256:sha,inputsSha256:null, workerSha256:sha,input};
  const nodeBytes = Buffer.from("node fixture"), nodeHash = createHash("sha256").update(nodeBytes).digest("hex");
  const stage:Stage = {archiveSha256:sha,workerSha256:sha,node:{path:"/bin/node",sha256:nodeHash},
    manifest:{artifact:input,from:{run,action,slot:"in"}}};
  const directoryStats = new Map<string,string>();
  const directories = new Set(["/","/bin","/synthetic","/synthetic/link",site.root,`${site.root}/roam`,`${site.root}/roam/deploy`,site.runDir,`${site.runDir}/${run}`]);
  const files = new Map<string,Buffer>([[stage.node.path,nodeBytes]]), inodes = new Map<string,number>(), symlinks = new Set<string>(), events:Event[] = [];
  let failSync = false, failLaunch = false, uncertainWrite = false, swapOnRead = false, overRead = false, absenceProved = true, launches = 0, terminalExit = 0;
  let pauseAction:undefined|{entered:()=>void;wait:Promise<void>};
  const ok = (text="") => ({exit:0,signal:null,stdout:Buffer.from(text)});
  const failure = () => ({exit:1,signal:null,stdout:Buffer.alloc(0)});
  const channel = {
    async runShort(argv:readonly string[],stdin?:Buffer) {
      events.push({kind:"command",argv:[...argv],...(stdin ? {bytes:stdin.length} : {})});
      const path = argv.at(-1)!;
      if (argv[0] === "/bin/mkdir") {
        if (path === `${site.runDir}/${run}/${action}` && pauseAction) {pauseAction.entered(); await pauseAction.wait;}
        if (directories.has(path)) return failure(); directories.add(path); return ok();
      }
      if (argv[0] === "/usr/bin/stat") {
        if (symlinks.has(path)) return ok("1000:41c0:1:0:1:1\n1000:a1ff:1:0:1:3\n");
        if (path === stage.node.path) return ok(`1000:41c0:1:0:1:1\n1000:81ed:1:${nodeBytes.length}:1:3\n`);
        if (directories.has(path)) return ok(`1000:41c0:1:0:1:1\n${directoryStats.get(path) ?? "1000:41c0"}:1:0:1:2\n`);
        const bytes = files.get(path); return bytes ? ok(`1000:41c0:1:0:1:1\n1000:8180:1:${bytes.length}:1:${inodes.get(path) ?? 3}\n`) : failure();
      }
      if (argv[0] === "/bin/chmod") return files.has(path) ? ok() : failure();
      if (argv[0] === "/bin/rm") return files.delete(path) ? ok() : failure();
      if (argv[0] === "/bin/sync") return failSync ? failure() : ok();
      if (argv[0] === "/bin/dd" && argv[1]?.startsWith("of=")) {
        const path = argv[1].slice(3), previous = files.get(path);
        if (!previous || !stdin) return failure();
        files.set(path,Buffer.concat([previous,stdin]));
        return uncertainWrite ? {exit:null,signal:null,stdout:Buffer.alloc(0),hcError:"cli-timeout"} : ok();
      }
      if (argv[0] === "/bin/dd" && argv[1]?.startsWith("if=")) {
        const path = argv[1].slice(3), bytes = files.get(path), skip = Number(argv[3]?.slice(5)), count = Number(argv[4]?.slice(6));
        if (swapOnRead) {inodes.set(path,4); swapOnRead=false;}
        return bytes ? {exit:0,signal:null,stdout:overRead ? Buffer.concat([bytes.subarray(skip,skip+count),Buffer.from([1])]) : bytes.subarray(skip,skip+count)} : failure();
      }
      if (argv[0] === "/usr/bin/sha256sum") {
        const bytes = files.get(path); return bytes ? ok(`${createHash("sha256").update(bytes).digest("hex")}  ${path}\0`) : failure();
      }
      throw Error("unexpected command");
    },
    async write(path:string,bytes:Buffer) { events.push({kind:"write",path}); files.set(path,Buffer.from(bytes)); },
    async read(path:string) { events.push({kind:"read",path}); const bytes = files.get(path); return bytes ? Buffer.from(bytes) : null; },
    boot() {return other;},
    async identity() {return target;},
    async statAbsent(path:string) {return absenceProved && !files.has(path) && !symlinks.has(path);},
    async terminal() {return {exit:terminalExit,signal:null};},
    async running() {return true;},
    async run(argv:readonly string[]) { events.push({kind:"launch",argv:[...argv]}); launches++; if (failLaunch) throw Error("core-changed"); return {terminal:"fixture"}; },
  };
  fixture.channel = channel;
  onTestFinished(() => {fixture.channel = undefined;});
  const route = await openDeployRoute({binary:"/bin/hc",env:{HC_SOCKET:"/fixture/socket"},enrolled:[peer]},peer,
    {local:"hub-core",remote:"box-core"},{root:ownerRoot,run});
  return {site,peer,q,stage,events,files,directories,directoryStats,symlinks,route,get launches(){return launches;},set failSync(value:boolean){failSync=value;},set failLaunch(value:boolean){failLaunch=value;},set uncertainWrite(value:boolean){uncertainWrite=value;},set swapOnRead(value:boolean){swapOnRead=value;},set overRead(value:boolean){overRead=value;},set absenceProved(value:boolean){absenceProved=value;},set pauseAction(value:{entered:()=>void;wait:Promise<void>}){pauseAction=value;},set terminalExit(value:number){terminalExit=value;}};
}

test("the public short-command route refuses mutation", async ({ onTestFinished }) => {
  const f = await harness(onTestFinished);
  await expect(f.route.runShort(f.peer,["/bin/rm","--","/synthetic/nonce"])).rejects.toThrow();
  expect(f.events).toHaveLength(0);
});

test("a failed or throwing stage verifier never launches the worker", async ({ onTestFinished }) => {
  const f = await harness(onTestFinished);
  let checks = 0;
  const denied = await f.route.startJob(f.site,f.q,f.stage,async () => {checks++; return {ok:false,reason:"invalid"};});
  expect(denied.state).toBe("unknown");
  const otherQ = {...f.q,action:actionId(run,f.site.machine,"stage",sha,0),step:"stage" as const,verb:"stage" as const};
  const thrown = await f.route.startJob(f.site,otherQ,f.stage,async () => {checks++; throw Error("private verifier detail");});
  expect(thrown.state).toBe("unknown");
  expect(JSON.stringify(thrown)).not.toContain("private verifier detail");
  expect([checks,f.launches]).toEqual([2,0]);
});

test("a noncanonical site run directory cannot launch a worker", async ({ onTestFinished }) => {
  const f = await harness(onTestFinished), site = {...f.site,runDir:`${f.site.root}/other`};
  f.directories.add(site.runDir); f.directories.add(`${site.runDir}/${run}`);
  expect((await f.route.startJob(site,f.q,f.stage,async () => ({ok:true}))).state).toBe("unknown");
  expect(f.launches).toBe(0);
});

test("a symlinked remote root ancestor cannot launch a worker", async ({ onTestFinished }) => {
  const f = await harness(onTestFinished,"/synthetic/link/root");
  f.symlinks.add("/synthetic/link");
  expect((await f.route.startJob(f.site,f.q,f.stage,async () => ({ok:true}))).state).toBe("unknown");
  expect(f.launches).toBe(0);
});

test("a wrong Node digest never launches", async ({ onTestFinished }) => {
  const f = await harness(onTestFinished);
  f.stage.node.sha256 = "b".repeat(64);
  expect((await f.route.startJob(f.site,f.q,f.stage,async () => ({ok:true}))).state).toBe("unknown");
  expect(f.launches).toBe(0);
});

test("a symlinked Node cannot launch even when its bytes match", async ({ onTestFinished }) => {
  const f = await harness(onTestFinished);
  f.symlinks.add(f.stage.node.path);
  expect((await f.route.startJob(f.site,f.q,f.stage,async () => ({ok:true}))).state).toBe("unknown");
  expect(f.launches).toBe(0);
});

test("a verifier cannot redirect the pinned staged entry", async ({ onTestFinished }) => {
  const f = await harness(onTestFinished);
  await f.route.startJob(f.site,f.q,f.stage,async (_route,_peer,_site,stage) => {stage.archiveSha256 = "b".repeat(64); return {ok:true};});
  const launch = f.events.find(e => e.kind === "launch");
  expect(launch?.argv?.[3]).toBe(`${f.site.root}/roam/deploy/staged/${sha}/package/dist/roam/cli.mjs`);
});

test("syncs the request and its parents before verifying or launching", async ({ onTestFinished }) => {
  const f = await harness(onTestFinished);
  await f.route.startJob(f.site,f.q,f.stage,async () => {f.events.push({kind:"verify"}); return {ok:true};});
  const actionDir = `${f.site.runDir}/${run}/${f.q.action}`, slotDir = `${actionDir}/act`, request = `${slotDir}/request.json`;
  const syncIndex = f.events.findIndex(e => e.argv?.[0] === "/bin/sync");
  expect(f.events[syncIndex]?.argv).toEqual(["/bin/sync",request,slotDir,actionDir,`${f.site.runDir}/${run}`,f.site.runDir]);
  const verifyIndex = f.events.findIndex(e => e.kind === "verify"), launchIndex = f.events.findIndex(e => e.kind === "launch");
  expect(syncIndex).toBeGreaterThanOrEqual(0);
  expect(verifyIndex).toBeGreaterThan(syncIndex);
  expect(launchIndex).toBeGreaterThan(verifyIndex);
  expect(f.launches).toBe(1);
});

test("an existing action directory is synced before its new slot is published", async ({ onTestFinished }) => {
  const f = await harness(onTestFinished), runDir = `${f.site.runDir}/${run}`, actionDir = `${runDir}/${f.q.action}`;
  f.directories.add(actionDir);
  await f.route.startJob(f.site,f.q,f.stage,async () => ({ok:true}));
  const syncs = f.events.filter(e => e.argv?.[0] === "/bin/sync").map(e => e.argv);
  expect(syncs).toEqual([["/bin/sync",actionDir,runDir],
    ["/bin/sync",`${actionDir}/act/request.json`,`${actionDir}/act`,actionDir,runDir,f.site.runDir]]);
  expect(f.launches).toBe(1);
});

test("transfers and reads back binary data in bounded ordered chunks", async ({ onTestFinished }) => {
  const f = await harness(onTestFinished), dir = mkdtempSync(join(tmpdir(),"deploy-transfer-"));
  onTestFinished(async () => {await rm(dir,{recursive:true,force:true});});
  const data = Buffer.alloc(4*1024*1024+113); for (let i=0;i<data.length;i++) data[i] = i%251;
  const source = join(dir,"source"), output = join(dir,"output");
  const handle = await open(source,"wx",0o600); try {await handle.writeFile(data); await handle.sync();} finally {await handle.close();}
  const ref = {name:"pack.bin",bytes:data.length,sha256:createHash("sha256").update(data).digest("hex")};
  await f.route.transfer("put",run,f.q.action,"in",ref,source,data.length);
  await f.route.transfer("get",run,f.q.action,"in",ref,output,data.length);
  expect((await readFile(output)).equals(data)).toBe(true);
  const target = `${f.site.runDir}/${run}/${f.q.action}/in/${ref.name}`;
  expect(f.events).toContainEqual({kind:"command",argv:["/bin/sync",target,`${f.site.runDir}/${run}/${f.q.action}/in`,
    `${f.site.runDir}/${run}/${f.q.action}`,`${f.site.runDir}/${run}`,f.site.runDir]});
  const writes = f.events.filter(e => e.argv?.[0] === "/bin/dd" && e.argv[1]?.startsWith("of="));
  expect(writes.map(e => e.bytes)).toEqual([4*1024*1024,113]);
  expect(writes.map(e => e.argv)).toEqual(Array(2).fill(["/bin/dd",`of=${target}`,"oflag=append","conv=notrunc","bs=1M"]));
  const reads = f.events.filter(e => e.argv?.[0] === "/bin/dd" && e.argv[1]?.startsWith("if="));
  expect(reads.map(e => e.argv)).toEqual([
    ["/bin/dd",`if=${target}`,"iflag=skip_bytes,count_bytes","skip=0","count=4194304","bs=1M"],
    ["/bin/dd",`if=${target}`,"iflag=skip_bytes,count_bytes","skip=4194304","count=113","bs=1M"],
  ]);
});

test("an oversized chunk stops before the next range", async ({ onTestFinished }) => {
  const f = await harness(onTestFinished), dir = mkdtempSync(join(tmpdir(),"deploy-overread-"));
  onTestFinished(async () => {await rm(dir,{recursive:true,force:true});});
  const data = Buffer.alloc(4*1024*1024+8,17), slot = `${f.site.runDir}/${run}/${f.q.action}/in`;
  f.directories.add(`${f.site.runDir}/${run}/${f.q.action}`); f.directories.add(slot); f.files.set(`${slot}/pack.bin`,data);
  const ref = {name:"pack.bin",bytes:data.length,sha256:createHash("sha256").update(data).digest("hex")};
  f.overRead = true;
  await expect(f.route.transfer("get",run,f.q.action,"in",ref,join(dir,"output"),data.length)).rejects.toThrow();
  expect(f.events.filter(e => e.argv?.[0] === "/bin/dd")).toHaveLength(1);
});

test("a source file replaced during transfer is not accepted", async ({ onTestFinished }) => {
  const f = await harness(onTestFinished), dir = mkdtempSync(join(tmpdir(),"deploy-swap-"));
  onTestFinished(async () => {await rm(dir,{recursive:true,force:true});});
  const data = Buffer.from("unchanged bytes"), source = join(dir,"source"), output = join(dir,"output");
  await writeFile(source,data,{mode:0o600});
  const ref = {name:"pack.bin",bytes:data.length,sha256:createHash("sha256").update(data).digest("hex")};
  await f.route.transfer("put",run,f.q.action,"in",ref,source,data.length);
  f.swapOnRead = true;
  await expect(f.route.transfer("get",run,f.q.action,"in",ref,output,data.length)).rejects.toThrow();
});

test("the binary nonce probe removes only its reserved file and proves absence", async ({ onTestFinished }) => {
  const f = await harness(onTestFinished), route = await f.route.probe();
  const path = `${f.site.root}/roam/preflight/${run}/${f.site.machine}/nonce`, bytes = Buffer.alloc(32,255);
  expect(await route.resolve()).toBe(f.site.machine);
  await route.put(path,bytes);
  expect((await route.read(path,33)).equals(bytes)).toBe(true);
  expect(await route.remove(path)).toBe(true);
  expect(await f.route.confirmProbeAbsent(path)).toBe(true);
  expect(f.events.filter(e => e.argv?.[0] === "/bin/rm").map(e => e.argv)).toEqual([["/bin/rm","--",path]]);
  await expect(route.remove(`${path}-other`)).rejects.toThrow();
  expect(f.files.has(path)).toBe(false);
});

test("probe cleanup refuses a changed nonce file", async ({ onTestFinished }) => {
  const f = await harness(onTestFinished), route = await f.route.probe();
  const path = `${f.site.root}/roam/preflight/${run}/${f.site.machine}/nonce`;
  await route.put(path,Buffer.alloc(32,255));
  f.files.set(path,Buffer.alloc(32,0));
  await expect(route.remove(path)).rejects.toThrow();
  expect(f.events.filter(e => e.argv?.[0] === "/bin/rm")).toHaveLength(0);
});

test("probe cleanup holds when absence cannot be proved", async ({ onTestFinished }) => {
  const f = await harness(onTestFinished), route = await f.route.probe();
  const path = `${f.site.root}/roam/preflight/${run}/${f.site.machine}/nonce`;
  await route.put(path,Buffer.alloc(32,255));
  f.absenceProved = false;
  expect(await route.remove(path)).toBe(false);
  expect(await route.remove(path)).toBe(false);
  expect(f.events.filter(e => e.argv?.[0] === "/bin/rm")).toHaveLength(1);
});

test("an uncertain chunk abandons its slot and is never replayed", async ({ onTestFinished }) => {
  const f = await harness(onTestFinished), dir = mkdtempSync(join(tmpdir(),"deploy-uncertain-"));
  onTestFinished(async () => {await rm(dir,{recursive:true,force:true});});
  const data = Buffer.from("binary fixture"), source = join(dir,"source");
  await writeFile(source,data,{mode:0o600});
  const ref = {name:"pack.bin",bytes:data.length,sha256:createHash("sha256").update(data).digest("hex")};
  f.uncertainWrite = true;
  await expect(f.route.transfer("put",run,f.q.action,"in",ref,source,data.length)).rejects.toThrow();
  await expect(f.route.transfer("put",run,f.q.action,"in",ref,source,data.length)).rejects.toThrow();
  expect(f.events.filter(e => e.argv?.[0] === "/bin/dd" && e.argv[1]?.startsWith("of="))).toHaveLength(1);
  expect(f.events.filter(e => e.argv?.[0] === "/bin/sync")).toHaveLength(0);
});

test("a failed sync holds without verifying or launching", async ({ onTestFinished }) => {
  const f = await harness(onTestFinished);
  f.failSync = true;
  let checks = 0;
  const result = await f.route.startJob(f.site,f.q,f.stage,async () => {checks++; return {ok:true};});
  expect(result.state).toBe("unknown");
  expect([checks,f.launches]).toEqual([0,0]);
});

test("a core change after launch never triggers a second launch", async ({ onTestFinished }) => {
  const f = await harness(onTestFinished);
  f.failLaunch = true;
  const verify = async () => ({ok:true as const});
  expect((await f.route.startJob(f.site,f.q,f.stage,verify)).state).toBe("unknown");
  expect((await f.route.startJob(f.site,f.q,f.stage,verify)).state).toBe("unknown");
  expect(f.launches).toBe(1);
});

test("reconciliation never calls an in-progress publication absent", async ({ onTestFinished }) => {
  const f = await harness(onTestFinished);
  let release!:()=>void, entered!:()=>void;
  const wait = new Promise<void>(resolve => {release=resolve;}), ready = new Promise<void>(resolve => {entered=resolve;});
  f.pauseAction = {entered,wait};
  const job = f.route.startJob(f.site,f.q,f.stage,async () => ({ok:true}));
  try {
    const reached = await Promise.race([ready.then(() => true),job.then(() => false)]);
    expect(reached).toBe(true);
    if (reached) expect((await f.route.readReceipt(f.site,f.q,"act")).state).toBe("unknown");
  } finally {release(); await job;}
});

test("a missing slot is unpublished after its private parents are checked", async ({ onTestFinished }) => {
  const f = await harness(onTestFinished);
  expect((await f.route.readReceipt(f.site,f.q,"act")).state).toBe("absent");
});

test("an oversized request is held before it is read", async ({ onTestFinished }) => {
  const f = await harness(onTestFinished);
  await f.route.startJob(f.site,f.q,f.stage,async () => ({ok:true}));
  const file = `${f.site.runDir}/${run}/${f.q.action}/act/request.json`;
  f.files.set(file,Buffer.alloc(65_537));
  expect((await f.route.readReceipt(f.site,f.q,"act")).state).toBe("unknown");
  expect(f.events.filter(e => e.kind === "read" && e.path === file)).toHaveLength(0);
});

test("a valid request with a different nonce is unknown", async ({ onTestFinished }) => {
  const f = await harness(onTestFinished);
  await f.route.startJob(f.site,f.q,f.stage,async () => ({ok:true}));
  const file = `${f.site.runDir}/${run}/${f.q.action}/act/request.json`;
  f.files.set(file,encodeRequest({...f.q,nonce:run}));
  expect((await f.route.readReceipt(f.site,f.q,"act")).state).toBe("unknown");
});

test("a broken request symlink never proves the job was unpublished", async ({ onTestFinished }) => {
  const f = await harness(onTestFinished);
  await f.route.startJob(f.site,f.q,f.stage,async () => ({ok:true}));
  const file = `${f.site.runDir}/${run}/${f.q.action}/act/request.json`;
  f.files.delete(file); f.symlinks.add(file);
  expect((await f.route.readReceipt(f.site,f.q,"act")).state).toBe("unknown");
});

test("a verified started process without a receipt is in flight", async ({ onTestFinished }) => {
  const f = await harness(onTestFinished);
  await f.route.startJob(f.site,f.q,f.stage,async () => ({ok:true}));
  const file = `${f.site.runDir}/${run}/${f.q.action}/act/started.json`;
  f.files.set(file,Buffer.from(canonicalJson({pid:42,birth:"linux:123"})));
  expect(await f.route.readReceipt(f.site,f.q,"act")).toEqual({state:"in-flight",started:{pid:42,birth:"linux:123"}});
});

test("accepts only a durable matching receipt with the matching exit", async ({ onTestFinished }) => {
  const f = await harness(onTestFinished);
  await f.route.startJob(f.site,f.q,f.stage,async () => ({ok:true}));
  const dir = mkdtempSync(join(tmpdir(),"deploy-job-fixture-"));
  onTestFinished(async () => {await rm(dir,{recursive:true,force:true});});
  async function syncDir() {const h = await open(dir,"r"); try {await h.sync();} finally {await h.close();}}
  const started = Buffer.from(canonicalJson({pid:42,birth:"linux:123"}));
  const start = await open(join(dir,"started.json"),"wx",0o600);
  try {await start.writeFile(started); await start.sync();} finally {await start.close();}
  await syncDir();
  const receipt = {version:1 as const,run,action:f.q.action,role:f.q.role,nonce:f.q.nonce,machine:f.q.target,boot:other,
    workerSha256:f.q.workerSha256,outcome:"success" as const,effectSha256:sha,artifacts:[]};
  const bytes = encodeReceipt(receipt), tmp = join(dir,"receipt.new");
  const output = await open(tmp,"wx",0o600);
  try {await output.writeFile(bytes); await output.sync();} finally {await output.close();}
  await rename(tmp,join(dir,"receipt.json")); await syncDir();
  const slot = `${f.site.runDir}/${run}/${f.q.action}/act`;
  f.files.set(`${slot}/started.json`,await readFile(join(dir,"started.json")));
  f.files.set(`${slot}/receipt.json`,await readFile(join(dir,"receipt.json")));
  expect(await f.route.readReceipt(f.site,f.q,"act")).toEqual({state:"receipt",receipt});
  f.files.set(`${slot}/receipt.json`,encodeReceipt({...receipt,nonce:run}));
  expect((await f.route.readReceipt(f.site,f.q,"act")).state).toBe("unknown");
  f.files.set(`${slot}/receipt.json`,Buffer.from("{malformed"));
  expect((await f.route.readReceipt(f.site,f.q,"act")).state).toBe("unknown");
  f.files.set(`${slot}/receipt.json`,Buffer.alloc(65_537));
  expect((await f.route.readReceipt(f.site,f.q,"act")).state).toBe("unknown");
  f.files.set(`${slot}/receipt.json`,bytes); f.terminalExit = 10;
  expect((await f.route.readReceipt(f.site,f.q,"act")).state).toBe("unknown");
});

test.for(["inputs","act",`observe-${"a".repeat(32)}`])("an upload cannot reserve job slot %s", async (slot,{onTestFinished}) => {
  const f = await harness(onTestFinished);
  const dir = mkdtempSync(join(tmpdir(),"deploy-transfer-")), source = join(dir,"source");
  onTestFinished(async () => {await rm(dir,{recursive:true,force:true});});
  await writeFile(source,"x",{mode:0o600,flag:"wx"});
  const ref = {name:"receipt.json",sha256:createHash("sha256").update("x").digest("hex"),bytes:1};
  await expect(f.route.transfer("put",run,f.q.action,slot,ref,source,1)).rejects.toThrow("invalid-input");
  expect(f.events).toEqual([]);
});

test.for([
  ["foreign deploy directory","/synthetic/roam","1001:41c0"],
  ["non-private deploy directory","/synthetic/roam","1000:41ed"],
  ["group-writable node parent","/bin","1000:41d0"],
  ["world-writable node parent","/bin","1000:41c2"],
])("holds launch for a %s", async ([_case,path,stat],{onTestFinished}) => {
  const f = await harness(onTestFinished);
  f.directoryStats.set(path,stat);
  expect(await f.route.startJob(f.site,f.q,f.stage,async () => ({ok:true}))).toEqual({state:"unknown",reason:"unavailable"});
  expect(f.launches).toBe(0);
});

test("a published request without started.json is pending, not absent", async ({onTestFinished}) => {
  const f = await harness(onTestFinished);
  await f.route.startJob(f.site,f.q,f.stage,async () => ({ok:true}));
  expect(f.launches).toBe(1);
  expect(await f.route.readReceipt(f.site,f.q,"act")).toEqual({state:"unknown",reason:"pending"});
});

test.for(["boot","workerSha256","machine","unknown outcome","saved request","slot"])("holds a completed job on mismatched %s", async (field,{onTestFinished}) => {
  const f = await harness(onTestFinished);
  await f.route.startJob(f.site,f.q,f.stage,async () => ({ok:true}));
  const slot = field === "slot" ? "in" : "act", dir = `${f.site.runDir}/${run}/${f.q.action}/${slot}`;
  f.directories.add(dir);
  if (field === "slot") f.files.set(`${dir}/request.json`,encodeRequest(f.q));
  if (field === "saved request") f.files.set(`${dir}/request.json`,encodeRequest({...f.q,revision:2}));
  f.files.set(`${dir}/started.json`,Buffer.from(canonicalJson({pid:42,birth:"linux:123"})));
  const receipt = {version:1 as const,run,action:f.q.action,role:f.q.role,nonce:f.q.nonce,artifacts:[],
    machine:field === "machine" ? run : f.q.target, boot:field === "boot" ? run : other,
    workerSha256:field === "workerSha256" ? "b".repeat(64) : f.q.workerSha256};
  const unknown = field === "unknown outcome";
  f.terminalExit = unknown ? 11 : 0;
  f.files.set(`${dir}/receipt.json`,encodeReceipt(unknown ? {...receipt,outcome:"unknown"} : {...receipt,outcome:"success",effectSha256:sha}));
  expect(await f.route.readReceipt(f.site,f.q,slot)).toEqual({state:"unknown",reason:"unavailable"});
});

test("an inputs upload cannot replace either input slot",async ({onTestFinished})=>{
  const f = await harness(onTestFinished);
  const dir = mkdtempSync(join(tmpdir(),"deploy-inputs-")), source = join(dir,"source");
  onTestFinished(()=>rm(dir,{recursive:true,force:true}));
  await writeFile(source,"{}",{mode:0o600,flag:"wx"});
  const put = (slot:string,name:string)=>f.route.transfer("put",run,f.q.action,slot,
    {name,sha256:createHash("sha256").update("{}").digest("hex"),bytes:2},source,2);
  await put("in","spec.json");
  await put("inputs","inputs.json");
  await expect(put("inputs","inputs.json")).rejects.toThrow();
  const inputsSha256 = createHash("sha256").update("{}").digest("hex");
  await f.route.startJob(f.site,{...f.q,inputsSha256},f.stage,async()=>({ok:true}));
  expect(f.launches).toBe(1);
  for (const file of ["in/spec.json","inputs/inputs.json"]) expect(f.files.get(`${f.site.runDir}/${run}/${f.q.action}/${file}`)).toEqual(Buffer.from("{}"));
});

test("missing provider inputs leave the request unpublished",async ({onTestFinished})=>{
  const f = await harness(onTestFinished);
  await f.route.startJob(f.site,{...f.q,inputsSha256:sha},f.stage,async()=>({ok:true}));
  expect(f.files.has(`${f.site.runDir}/${run}/${f.q.action}/act/request.json`)).toBe(false);
  expect(f.launches).toBe(0);
});

test("only the enrolled box route can settle a pre-spec snapshot",async({onTestFinished})=>{
  const root=realpathSync(mkdtempSync(join(tmpdir(),"snap-box-"))), dir=join(root,"roam/deploy/runs",run);
  onTestFinished(async()=>{vi.restoreAllMocks();await rm(root,{recursive:true,force:true});});
  await mkdir(dir,{recursive:true,mode:0o700});
  const f=await harness(onTestFinished,"/synthetic",root), target=f.site.machine;
  const pins=workerPins(run,{[target]:sha}), hash=(bytes:string|Buffer)=>createHash("sha256").update(bytes).digest("hex");
  const stage={...f.stage,manifest:{artifact:{name:"tree.json",sha256:sha,bytes:100},from:pins.bootstrap[target]}};
  const hub={root,agentDir:join(root,"agent"),machine:other,role:"hub",runDir:join(root,"roam/deploy/runs")};
  const approval={attempt:run,hub:other,controller:piSessionId(1),archiveSha256:sha,platformsSha256:sha};
  const managerRoute={coreId:"box-core",socket:"/fixture/core.sock"},label="spider-roam-supervisor-v0.service";
  const section={platform:'linux' as const,arch:'x64' as const,native:nativeFixture(),nodePath:stage.node.path,restarters:idleRestarters(),reserveBytes:10,roots:{approved:["/fixture"],transcripts:[],formerWriters:[],state:[]},
    managers:[{kind:"systemd",id:label,owner:501,route:managerRoute}],shim:{path:"/loader",sha256:sha}};
  const hubSection={...section,platform:'darwin',arch:'arm64',native:nativeFixture(true),managers:[{kind:"launchd",id:"com.spider.roam.hub-v0",owner:501,route:{coreId:"hub-core",socket:"/fixture/hub.sock"}}]};
  const policy=canonicalJson({v:2,machines:{[target]:section,[other]:hubSection}});
  const helper={
    [target]:{nativeFrom:'policy',sha256:sha,nodePath:section.nodePath,platform:section.platform,arch:section.arch},
    [other]:{nativeFrom:'policy',sha256:sha,nodePath:hubSection.nodePath,platform:hubSection.platform,arch:hubSection.arch},
  };
  const cut={mode:"trial",release:sha,helper,helperManifestSha256:sha,policy:hash(policy),old:{[target]:sha,[other]:sha},attempt:run,approval:hash(canonicalJson(approval)),window:{start:0,end:Number.MAX_SAFE_INTEGER}};
  const retained={cut,archive:sha,scope:{cohort:[{id:target,core:"box-core"},{id:other,core:"hub-core"}]},context:{router:piSessionId(2)}};
  const doc=canonicalJson({approval,cut});
  await writeFile(join(dir,"cut.json"),doc,{mode:0o600});
  await writeFile(join(dir,"cut-pin.json"),canonicalJson({pin:{attempt:run,sha256:hash(doc),bytes:doc.length},cut}),{mode:0o600});
  const used=join(root,"roam/deploy/approval-attempts");await mkdir(used,{mode:0o700});
  await writeFile(join(used,`${run}.json`),canonicalJson({version:2,attempt:run,archiveSha256:sha,releaseSha256:sha,operation:'trial',
    approvalSha256:cut.approval,cutSha256:hash(canonicalJson({version:1,approval,cut,scope:retained.scope,context:retained.context})),cohortSha256:hash(canonicalJson(retained.scope.cohort)),aliasesSha256:sha,enrollmentSha256:sha}),{mode:0o600});
  const inputs=join(root,"roam/deploy/cut-inputs");
  await mkdir(inputs,{mode:0o700});
  await writeFile(join(inputs,`${cut.policy}.json`),policy,{mode:0o600});

  // A snapshot settles an existing stage. Supply its pinned request and extraction.
  const stageSlot=`observe-${"b".repeat(32)}`;
  const requestStage={run,target,core:"box-core",cutSha256:hash(doc),approvalSha256:cut.approval,stage,policySha256:cut.policy,slot:stageSlot};
  const extraction:stages.Extraction={worker:stage,packageDir:join(f.site.root,"roam/deploy/staged",sha,"package"),
    manifest:stage.manifest.artifact,nodeArtifact:{name:"node",bytes:12,sha256:stage.node.sha256},transferMs:1,preparationMs:1};
  await writeFile(join(dir,`stage-${target}.json`),canonicalJson(requestStage),{mode:0o600});
  await mkdir(join(dir,"stage",stageSlot),{recursive:true,mode:0o700});
  await writeFile(join(dir,"stage",stageSlot,"stage.json"),canonicalJson(extraction),{mode:0o600});
  const verify=vi.spyOn(stages,"verifyStage").mockResolvedValue({ok:true});
  const member={ctx:{site:f.site,stage,verify:stages.verifyStage},core:"box-core",route:f.route,peer:f.peer};
  const sites=new Map<string,unknown>([[target,member],[other,{core:"hub-core",ctx:{site:hub}}]]);
  vi.spyOn(compose,"openDeployment").mockResolvedValue({approval,pins,retained,sites,
    platforms:new Map([[target,"linux-x64-127"]]),release:{archiveSha256:sha,pi:f.peer.pi}} as unknown as compose.OwnerDeployment);
  member.core="different";
  await expect(snapshotSite(root,run,target,"start")).rejects.toThrow();expect(f.launches).toBe(0);
  member.core="box-core";
  await expect(snapshotSite(root,run,target,"start")).rejects.toThrow("snapshot-pending");
  expect(f.launches).toBe(1);
  expect(verify).toHaveBeenCalledWith(f.route,f.peer,f.site,stage);
  const request=[...f.files.keys()].find(file=>file.endsWith("/request.json"))!,q=parseSnapshot(f.files.get(request)!);
  const slot=request.slice(0,-"request.json".length);
  const facts={restarters:idleRestarters(),writers:{formerWritersSha256:sha,pins:[]},homes:[],sessions:[],rosterSha256:hash("[]"),settingsSha256:sha,policySha256:sha,deployPolicySha256:cut.policy,loader:"/loader",loaderSha256:sha,
    activeCli:"/fixture/pkg/dist/roam/cli.mjs",activeSha256:sha,activeBuild:fixtureBuild.join("\n"),configSha256:sha,
    freeBytes:1000,safetyBytes:10,priorGeneration:0,detachedPath:`${dirname(stage.node.path)}:/bin`,
    jobs:[{mode:"supervisor-v0",label,definitionSha256:sha,node:"/fixture/node",path:"/bin",active:false,pid:null,birth:null}],
    managerInventory:{platform:"linux",uid:501,route:managerRoute,listed:[label],units:[{id:label,loaded:true,active:false,pid:null,fragment:"/fixture/unit",unitFileState:"enabled"}]},
    roots:{roots:["/fixture"],transcriptRoots:[],formerWriters:[],state:[]},rootIdentities:[{path:"/fixture",dev:"1",ino:"2"}],
    installed:{packageDir:"/fixture/pkg",treeSha256:sha,archiveSha256:sha,bundleSha256:sha,handler:{node:stage.node.path,entry:"/fixture/pkg/dist/roam/cli.mjs",nodeSha256:stage.node.sha256,entrySha256:sha}},
    staticInspection:{version:"1.2.3",entry:"/fixture/pkg/dist/roam/cli.mjs",entrySha256:sha,node:stage.node.path,nodeSha256:stage.node.sha256,nodeVersion:"v22.19.0",exit:0,stdoutSha256:hash("v22.19.0\n")},
    shim:{mode:"active",path:"/loader",dev:"1",ino:"2",fileMode:0o600,sha256:sha}};
  const bytes=Buffer.from(canonicalJson({request:q,boot:other,facts})),artifact={name:"snapshot.json",bytes:bytes.length,sha256:hash(bytes)};
  f.files.set(`${slot}started.json`,Buffer.from(canonicalJson({pid:123,birth:"linux:42"})));
  f.files.set(`${slot}snapshot.json`,bytes);
  f.files.set(`${slot}receipt.json`,encodeReceipt({version:1,run,action:q.action,nonce:q.nonce,role:"observe",machine:target,boot:other,
    workerSha256:sha,outcome:"success",effectSha256:artifact.sha256,artifacts:[artifact]}));
  f.terminalExit=11;
  await expect(snapshotSite(root,run,target,"settle")).rejects.toThrow();
  f.terminalExit=0;
  expect(await snapshotSite(root,run,target,"settle")).toEqual({artifact,from:{run,action:"snapshot",slot:`observe-${q.nonce.replaceAll("-","")}`}});
  expect(f.launches).toBe(1);
});
