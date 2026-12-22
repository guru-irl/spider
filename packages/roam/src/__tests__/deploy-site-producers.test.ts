import { piSessionId } from "./deploy-session-fixture";
import {nativeClosureRelPaths} from '../deploy-v14-native-closure';
import {readPublishedRecord} from '../deploy-publication-record';
import {nativeFixture} from './deploy-native-fixture';
import {idleRestarters} from './deploy-restarter-fixture';
import {fixtureBuild} from "./deploy-fakes";
import {inspectLegacyInstall} from "../deploy-site-physical";
import { createHash } from "node:crypto";
import childProcess from "node:child_process";
import fs from "node:fs";
import { EventEmitter } from "node:events";
import { syncBuiltinESMExports } from "node:module";
import { chmodSync, constants, copyFileSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { expect, test, vi, type TestContext } from "vitest";
import * as producers from "../deploy-site-producers";
import { canonicalJson } from "../deploy-wire";
import { parseDeployPolicy } from "../deploy-ledger-policy";
import { reservePolicy } from "../deploy-snapshot";
import { collectSnapshotFacts } from "../deploy-snapshot-facts";
import type { DeployMachinePolicy } from "../deploy-ledger-policy";
import { capturePriorTree,verifyPriorTree,readApprovedPriorTree } from "../deploy-prior-tree";
// @ts-expect-error The package generator is JavaScript without a declaration file.
import { extensionShim } from "../../../../scripts/extension-shim.mjs";

const machine="00000000-0000-4000-8000-000000000002";
const root="/fixture";
const section={platform:'linux' as const,arch:'x64' as const,native:nativeFixture(),nodePath:'/node',restarters:idleRestarters(),reserveBytes:42,roots:{approved:[root],transcripts:[`${root}/sessions`],formerWriters:[{path:`${root}/repo`,scope:"repo"}],state:[`${root}/state`]},
  managers:[{kind:"systemd",id:"spider-roam-supervisor.service",owner:501,route:{coreId:"core",socket:`${root}/core.sock`}}]};
const document={v:2,machines:{[machine]:section}};
const bytes=(value:unknown)=>Buffer.from(canonicalJson(value));
const sha=(value:Buffer)=>createHash("sha256").update(value).digest("hex");

test("v2 policy retains independently approved inputs and extracts reserve",()=>{
  const encoded=bytes(document);
  expect(parseDeployPolicy(encoded)).toEqual(document);
  expect(reservePolicy(encoded,sha(encoded),[machine])).toEqual({[machine]:42});
});

test("v1 reserve maps and malformed or noncanonical policy documents are refused",()=>{
  const invalid=[{[machine]:42},{...document,extra:true},
    {v:2,machines:{[machine]:{...section,roots:{...section.roots,approved:["/fixture/../other"]}}}},
    {v:2,machines:{[machine]:{...section,managers:[{...section.managers[0],unexpected:true}]}}},
    {v:2,machines:{[machine]:{...section,managers:[{...section.managers[0],id:"spider-roam-supervisor"}]}}},
    {v:2,machines:{[machine]:{...section,shim:{path:"relative",sha256:"a".repeat(64)}}}}];
  for(const value of invalid) expect(()=>parseDeployPolicy(bytes(value))).toThrow();
  const legacy=bytes({v:1,machines:{[machine]:section}});
  expect(()=>reservePolicy(legacy,sha(legacy),[machine])).toThrow();
  expect(()=>parseDeployPolicy(Buffer.concat([bytes(document),Buffer.from(" ")]))).toThrow();
});

test("policy digest and machine coverage mismatches hold",()=>{
  const encoded=bytes(document);
  expect(()=>reservePolicy(encoded,"0".repeat(64),[machine])).toThrow();
  expect(()=>reservePolicy(encoded,sha(encoded),[machine,"00000000-0000-4000-8000-000000000003"])).toThrow();
});

test("root observations bind each approved canonical directory to its lstat identity",({onTestFinished})=>{
  const dir=mkdtempSync(join(tmpdir(),"producer-roots-"));
  onTestFinished(()=>rmSync(dir,{recursive:true,force:true}));
  const a=join(dir,"a"),b=join(dir,"b");mkdirSync(a);mkdirSync(b);
  const result=producers.observeApprovedRoots([a,b]);
  expect(result).toEqual([a,b].map(path=>{const s=lstatSync(path,{bigint:true});return {path,dev:String(s.dev),ino:String(s.ino)};}));
  expect(producers.matchApprovedRoots([a,b],result)).toBe(true);
  expect(producers.matchApprovedRoots([a,b],result.slice(0,1))).toBe(false);
  expect(producers.matchApprovedRoots([a,b],[result[0],{...result[1],path:join(dir,"other")}])).toBe(false);
  expect(()=>producers.recheckApprovedRoots(result)).not.toThrow();
  renameSync(a,join(dir,"old-a"));mkdirSync(a);
  expect(()=>producers.recheckApprovedRoots(result)).toThrow();
});

test("collector records the selected root scope and the observed identities",({onTestFinished})=>{
  const dir=mkdtempSync(join(tmpdir(),"producer-collect-")),agentDir=join(dir,"agent"),loader=join(agentDir,"extensions/spider.ts");
  onTestFinished(()=>rmSync(dir,{recursive:true,force:true}));
  mkdirSync(join(agentDir,"extensions"),{recursive:true,mode:0o700});
  writeFileSync(loader,"shim",{mode:0o600});
  const site={root:dir,agentDir,runDir:join(dir,"roam/deploy/runs"),machine,role:"hub" as const};
  const policy:DeployMachinePolicy={platform:'darwin' as const,arch:'arm64' as const,native:nativeFixture(true),nodePath:'/node',restarters:idleRestarters(),reserveBytes:1,roots:{approved:[dir],transcripts:[],formerWriters:[],state:[]},
    managers:[{kind:"launchd",id:"com.spider.test",owner:501,route:{coreId:"core",socket:join(dir,"core.sock")}}]};
  const result=collectSnapshotFacts(site,{loader,loaderSha256:sha(Buffer.from("shim"))},policy);
  const st=lstatSync(dir,{bigint:true});
  expect(result.roots).toEqual({roots:[dir],transcriptRoots:[],formerWriters:[],state:[]});
  expect(result.rootIdentities).toEqual([{path:dir,dev:String(st.dev),ino:String(st.ino)}]);
});

function installedFixture({onTestFinished}:TestContext,lookalike=false,inside=false,version="1.2.3",legacy=false) {
  const root=mkdtempSync(join(tmpdir(),"producer-install-")),archive="a".repeat(64),run="00000000-0000-4000-8000-000000000001";
  const release=join(root,"runtime/spider-releases",archive),pkg=join(release,"node_modules/@guru-irl/spider"),node=join(root,"node");
  const site={root,agentDir:join(root,"agent"),runDir:join(root,"roam/deploy/runs"),machine,role:"box" as const};
  const put=(path:string,data:string,mode=0o600)=>{mkdirSync(dirname(path),{recursive:true,mode:0o700});writeFileSync(path,data,{mode});};
  const template=lookalike ? ['// spider PACKAGE shim, generated from scripts/extension-shim.mjs.',
    '// spider sqlite-addon-guard:v2',
    '  const bundle = fileURLToPath(new URL("../dist/extension.js", import.meta.url));',
    '          const selected = selectFirstBox(bundle, entry, "PACKAGE", layout, mapsPath, piVersion);',
    '          const native = selectNativeOnly(bundle, entry, "PACKAGE", mapsPath, prior);',''].join('\n') :
    readFileSync(new URL('../../../../scripts/package-extension.ts',import.meta.url),'utf8');
  const loader=inside ? join(pkg,"scripts/spider.ts") : join(site.agentDir,"extensions/spider.ts"),bundle=join(pkg,"dist/extension.js");
  const active=lookalike ? ['// spider STABLE shim, generated from scripts/extension-shim.mjs.',
    '// spider sqlite-addon-guard:v2',`  const bundle = ${JSON.stringify(bundle)};`,
    '          const selected = selectFirstBox(bundle, entry, "STABLE", layout, mapsPath, piVersion);',
    '          const native = selectNativeOnly(bundle, entry, "STABLE", mapsPath, prior);',''].join('\n') : extensionShim(bundle);
  const build=fixtureBuild.map(line=>`// ${line}\n`).join('');
  const files=[{path:"dist/extension.js.ready",data:fixtureBuild[0]},{path:"package.json",data:JSON.stringify({name:"@guru-irl/spider",version})},
    {path:"dist/roam/cli.mjs",data:"cli"},{path:"dist/extension.js",data:build},{path:"npm-shrinkwrap.json",data:"lock"},
    {path:"scripts/package-extension.ts",data:template},...(inside?[{path:"scripts/spider.ts",data:active}]:[])];
  for(const file of files) put(join(pkg,file.path),file.data);
  put(node,"fake node",0o700);put(join(root,"roam/active-release.json"),JSON.stringify(pkg));
  const entries=files.map(file=>({path:file.path,size:Buffer.byteLength(file.data),sha256:sha(Buffer.from(file.data)),exec:false}));
  const manifest=JSON.stringify({version:1,archiveSha256:archive,lockSha256:sha(Buffer.from("lock")),entries}),manifestSha256=sha(Buffer.from(manifest));
  const inventory:unknown[]=[],platforms=JSON.stringify({version:1,archiveSha256:archive,manifestSha256,lockSha256:sha(Buffer.from("lock")),
    platforms:[{os:"linux",arch:process.arch,archiveSha256:archive,lockSha256:sha(Buffer.from("lock")),inventorySha256:sha(Buffer.from(JSON.stringify(inventory))),inventory}]});
  const record=canonicalJson({version:1,run,archiveSha256:archive,manifestSha256,manifest,platformsSha256:sha(Buffer.from(platforms)),platforms,approvalSha256:"f".repeat(64)});
  const meta=join(release,".spider-deploy");
  if(!legacy){put(join(meta,"published.json"),record,0o400);chmodSync(meta,0o500);}
  onTestFinished(()=>{if(!legacy)chmodSync(meta,0o700);rmSync(root,{recursive:true,force:true});});
  if (!inside) put(loader,active);
  return {site,pkg,node,archive,record,loader,active,build,base:{node,nodeSha256:sha(Buffer.from("fake node")),activeCli:join(pkg,"dist/roam/cli.mjs"),activeSha256:sha(Buffer.from("cli"))}};
}

test.for(['hub','box'] as const)('draft and snapshot pin the v14 %s without a new publication record',async (role,ctx)=>{
  const f=installedFixture(ctx,false,false,'1.2.3',true),site={...f.site,role};
  const platform=role==='hub'?'darwin':'linux',home=realpathSync(site.root);
  const installed=role==='hub'?join(home,'.local/share/spider'):f.pkg;
  if(role==='hub'){
    vi.stubEnv('HOME',home);ctx.onTestFinished(()=>{vi.unstubAllEnvs();});
    mkdirSync(dirname(installed),{mode:0o700,recursive:true});renameSync(f.pkg,installed);
    writeFileSync(f.loader,extensionShim(join(installed,'dist/extension.js')));
    for(const name of ['.git','.spider'])mkdirSync(join(installed,name),{mode:0o700});
  }
  const tree=role==='hub'?installed:dirname(dirname(dirname(installed)));
  const paths=nativeClosureRelPaths(platform,process.arch);
  for(const path of paths){const file=join(tree,path);mkdirSync(dirname(file),{mode:0o700,recursive:true});writeFileSync(file,path,{mode:0o600});}
  const run=async(argv:readonly string[],timeout:number)=>{
    expect(argv).toEqual([f.node,'--version']);expect(timeout).toBeLessThanOrEqual(15000);
    return {code:0,stdout:Buffer.from('v22.19.0\n'),stderr:Buffer.alloc(0)};
  };
  const base={...f.base,activeCli:join(installed,'dist/roam/cli.mjs')};
  const draft=await producers.draftInstallation(site,f.node,run);
  const section={...draft,platform,arch:process.arch,nodePath:f.node,restarters:idleRestarters(),reserveBytes:1,
    roots:{approved:[home],transcripts:[],formerWriters:[],state:[]},
    managers:[{kind:role==='hub'?'launchd':'systemd',id:role==='hub'?'com.spider.roam.hub':'spider-roam-supervisor.service',owner:501,
      route:{coreId:'core',socket:join(home,'core.sock')}}]};
  expect(parseDeployPolicy(Buffer.from(canonicalJson({v:2,machines:{[machine]:section}}))).machines[machine]).toEqual(section);
  expect(draft.native.tree).toBe(tree);
  expect(draft.native.files.map(f=>f.relPath)).toEqual(paths);
  expect(draft.legacy).toMatchObject({version:'1.2.3',nodeVersion:'v22.19.0',entrySha256:base.activeSha256,nodeSha256:base.nodeSha256});
  const {pin,inspection}=await producers.observeInstalled(site,base,run);
  const runner=vi.spyOn(producers,'pinnedNodeVersionRunner').mockReturnValue(run);
  ctx.onTestFinished(()=>runner.mockRestore());
  const snapshot={...base,loader:f.loader,loaderSha256:sha(readFileSync(f.loader)),activeBuild:fixtureBuild.join('\n'),staticInspection:inspection};
  await expect(inspectLegacyInstall(site,pin,snapshot,'00000000-0000-4000-8000-000000000001')).resolves.toMatchObject({
    legacyTree:{treeSha256:draft.legacy!.treeSha256,build:fixtureBuild[0].slice('SPIDER_BUILD_ID='.length)}});
  expect(pin).toMatchObject({packageDir:installed,treeSha256:draft.legacy!.treeSha256});
  expect(pin).not.toHaveProperty('publishedSha256');
  if(role==='hub'){
    writeFileSync(join(installed,'.spider/live.db'),'SQLite format 3\0');
    expect((await producers.observeInstalled(site,base,run)).pin).toEqual(pin);
  }else{
    for(const name of ['.git','.spider']){
      mkdirSync(join(installed,name),{mode:0o700});
      await expect(producers.observeInstalled(site,base,run)).rejects.toThrow(name);
      fs.rmdirSync(join(installed,name));
    }
  }
  {
    const at={run:'00000000-0000-4000-8000-000000000001',action:'a'.repeat(64),slot:'act'};
    mkdirSync(join(site.runDir,at.run,at.action,at.slot),{recursive:true,mode:0o700});
    const prior=await capturePriorTree(site,at,undefined,pin.treeSha256);
    expect(prior.sha256).toBe(draft.legacy!.treeSha256);
    await verifyPriorTree(site,at,prior,undefined,pin.treeSha256);
    writeFileSync(join(installed,'unlisted'),'unapproved',{mode:0o600});
    await expect(verifyPriorTree(site,at,prior,undefined,pin.treeSha256)).rejects.toThrow('prior-tree-unverified');
    expect((await producers.observeInstalled(site,base,run)).pin.treeSha256).not.toBe(pin.treeSha256);
    fs.unlinkSync(join(installed,'unlisted'));
  }
  const approved={path:f.loader,sha256:sha(readFileSync(f.loader))};
  await expect(producers.observeShimMode(site,pin,f.loader,approved)).resolves.toMatchObject({mode:'active'});
  await expect(readPublishedRecord(site)).rejects.toThrow();
  await expect(producers.observeInstalled(site,{...base,activeSha256:'0'.repeat(64)},run)).rejects.toThrow();
  writeFileSync(join(tree,paths[0]),'changed');
  expect((await producers.observeInstalled(site,base,run)).pin.treeSha256).not.toBe(pin.treeSha256);
  mkdirSync(join(tree,'.spider-deploy'),{mode:0o700});
  await expect(producers.observeInstalled(site,base,run)).rejects.toThrow();
});

test("installed tree pin and static inspection use the same verified prior tree",async ctx=>{
  const f=installedFixture(ctx);
  const run=async (argv:readonly string[],timeout:number)=>{
    expect(argv).toEqual([f.node,"--version"]);expect(timeout).toBeLessThanOrEqual(15000);
    return {code:0,stdout:Buffer.from("v22.19.0\n"),stderr:Buffer.alloc(0)};
  };
  const observed=await producers.observeInstalled(f.site,f.base,run),tree=await readApprovedPriorTree(f.site);
  expect(observed.pin).toMatchObject({packageDir:f.pkg,treeSha256:sha(tree),archiveSha256:f.archive,bundleSha256:sha(Buffer.from(f.build)),
    handler:{node:f.node,entry:f.base.activeCli,nodeSha256:f.base.nodeSha256,entrySha256:f.base.activeSha256}});
  expect(observed.inspection).toEqual({version:"1.2.3",entry:f.base.activeCli,entrySha256:f.base.activeSha256,
    node:f.node,nodeSha256:f.base.nodeSha256,nodeVersion:"v22.19.0",exit:0,stdoutSha256:sha(Buffer.from("v22.19.0\n"))});
});

test("static inspection accepts a prerelease with build metadata",async ctx=>{
  const f=installedFixture(ctx,false,false,"1.2.3-rc.1+build.2");
  const run=async()=>({code:0,stdout:Buffer.from("v22.19.0-rc.1+build.2\n"),stderr:Buffer.alloc(0)});
  const observed=await producers.observeInstalled(f.site,f.base,run);
  expect(observed.inspection).toMatchObject({version:"1.2.3-rc.1+build.2",nodeVersion:"v22.19.0-rc.1+build.2"});
});

test("shim mode is read from authenticated template bytes, not guessed from a marker",async ctx=>{
  const f=installedFixture(ctx),run=async()=>({code:0,stdout:Buffer.from("v22.19.0\n"),stderr:Buffer.alloc(0)});
  const {pin}=await producers.observeInstalled(f.site,f.base,run);
  const approved={path:f.loader,sha256:sha(Buffer.from(f.active))};
  const shim=await producers.observeShimMode(f.site,pin,f.loader,approved);
  expect(shim).toMatchObject({mode:"active",path:f.loader,sha256:approved.sha256});
  writeFileSync(f.loader,f.active+"// tampered\n");
  await expect(producers.observeShimMode(f.site,pin,f.loader,approved)).rejects.toThrow();
  rmSync(f.loader);
  await expect(producers.observeShimMode(f.site,pin,f.loader,approved)).rejects.toThrow();
});

test("an external shim needs its independently approved path and digest",async ctx=>{
  const f=installedFixture(ctx),run=async()=>({code:0,stdout:Buffer.from("v22.19.0\n"),stderr:Buffer.alloc(0)});
  const {pin}=await producers.observeInstalled(f.site,f.base,run);
  const approved={path:f.loader,sha256:sha(Buffer.from(f.active))};
  await expect(producers.observeShimMode(f.site,pin,f.loader)).rejects.toThrow();
  await expect(producers.observeShimMode(f.site,pin,f.loader,{...approved,sha256:"0".repeat(64)})).rejects.toThrow();
  await expect(producers.observeShimMode(f.site,pin,f.loader,{...approved,path:`${f.loader}.other`})).rejects.toThrow();
  await expect(producers.observeShimMode(f.site,pin,f.loader,approved)).resolves.toMatchObject({mode:"active",sha256:approved.sha256});
});

test("an in-tree shim carries its authenticated tree without an external policy pin",async ctx=>{
  const f=installedFixture(ctx,false,true),run=async()=>({code:0,stdout:Buffer.from("v22.19.0\n"),stderr:Buffer.alloc(0)});
  const {pin}=await producers.observeInstalled(f.site,f.base,run);
  const shim=await producers.observeShimMode(f.site,pin,f.loader);
  expect(shim).toMatchObject({mode:"active",path:f.loader,sha256:sha(Buffer.from(f.active)),tree:expect.any(String)});
  expect(sha(Buffer.from(shim.tree!))).toBe(pin.treeSha256);
  writeFileSync(f.loader,f.active+"// tampered\n");
  await expect(producers.observeShimMode(f.site,pin,f.loader)).rejects.toThrow();
});

test("an authenticated maintenance notice is classified as inert for its run",async ctx=>{
  const f=installedFixture(ctx),run=async()=>({code:0,stdout:Buffer.from("v22.19.0\n"),stderr:Buffer.alloc(0)});
  const {pin}=await producers.observeInstalled(f.site,f.base,run),id="00000000-0000-4000-8000-000000000001";
  const notice=`export default function(pi) {\n  pi.on("session_start", (_event, ctx) => {\n    const message = "Spider is paused for deployment ${id}.";\n    if (ctx.hasUI) ctx.ui.notify(message, "warning");\n    else process.stderr.write(message + "\\n");\n  });\n}\n`;
  writeFileSync(f.loader,notice);
  const approved={path:f.loader,sha256:sha(Buffer.from(notice))};
  await expect(producers.observeShimMode(f.site,pin,f.loader,approved,id)).resolves.toMatchObject({mode:"inert",sha256:approved.sha256});
  await expect(producers.observeShimMode(f.site,pin,f.loader,approved,machine)).rejects.toThrow();
  writeFileSync(f.loader,notice+"// unexpected\n");
  await expect(producers.observeShimMode(f.site,pin,f.loader,{path:f.loader,sha256:sha(readFileSync(f.loader))},id)).rejects.toThrow();
});

test("a matching but nonfunctional shim template is not classified active",async ctx=>{
  const f=installedFixture(ctx,true),run=async()=>({code:0,stdout:Buffer.from("v22.19.0\n"),stderr:Buffer.alloc(0)});
  const {pin}=await producers.observeInstalled(f.site,f.base,run);
  await expect(producers.observeShimMode(f.site,pin,f.loader,{path:f.loader,sha256:sha(Buffer.from(f.active))})).rejects.toThrow();
});

test("missing and tampered installed files or a different pinned Node hold",async ctx=>{
  const f=installedFixture(ctx),run=async()=>({code:0,stdout:Buffer.from("v22.19.0\n"),stderr:Buffer.alloc(0)});
  await expect(producers.observeInstalled(f.site,{...f.base,nodeSha256:"0".repeat(64)},run)).rejects.toThrow();
  writeFileSync(f.base.activeCli,"tampered");
  await expect(producers.observeInstalled(f.site,f.base,run)).rejects.toThrow();
  rmSync(f.base.activeCli);
  await expect(producers.observeInstalled(f.site,f.base,run)).rejects.toThrow();
});

test("the pinned Node runner binds execution to an open verified file",async ctx=>{
  const f=installedFixture(ctx);let executions=0;
  const runner=producers.pinnedNodeVersionRunner(f.base.nodeSha256,async(fd,timeout)=>{
    executions++;expect(timeout).toBe(15000);const bytes=Buffer.alloc(9);readSync(fd,bytes,0,9,0);
    expect(bytes.toString()).toBe("fake node");
    return {code:0,stdout:Buffer.from("v22.19.0\n"),stderr:Buffer.alloc(0)};
  });
  expect((await runner([f.node,"--version"],15000)).code).toBe(0);
  await expect(runner([f.node,"--eval","1"],15000)).rejects.toThrow();
  expect(executions).toBe(1);
  const changed=producers.pinnedNodeVersionRunner(f.base.nodeSha256,async()=>{
    renameSync(f.node,`${f.node}.old`);writeFileSync(f.node,"different",{mode:0o700});
    return {code:0,stdout:Buffer.from("v22.19.0\n"),stderr:Buffer.alloc(0)};
  });
  await expect(changed([f.node,"--version"],15000)).rejects.toThrow();
});

test("the Node runner holds if the executable path is replaced and restored",async ctx=>{
  const f=installedFixture(ctx);
  const runner=producers.pinnedNodeVersionRunner(f.base.nodeSha256,async()=>{
    renameSync(f.node,`${f.node}.old`);writeFileSync(f.node,"different",{mode:0o700});
    rmSync(f.node);renameSync(`${f.node}.old`,f.node);
    return {code:0,stdout:Buffer.from("v22.19.0\n"),stderr:Buffer.alloc(0)};
  });
  await expect(runner([f.node,"--version"],15000)).rejects.toThrow();
});

test("the pinned Node runner reaches a verified disposable executable",async({onTestFinished})=>{
  const dir=mkdtempSync(join(tmpdir(),"producer-node-"));
  onTestFinished(()=>rmSync(dir,{recursive:true,force:true}));
  const node=join(dir,"node");
  copyFileSync(realpathSync(process.execPath),node,constants.COPYFILE_FICLONE);
  chmodSync(node,0o700);
  // Sibling tests can change the shared ancestors' directory timestamps.
  // Keep the private directory, executable and all inode checks live.
  const shared=new Map<string,bigint>();
  for(let parent=dirname(dir);;parent=dirname(parent)){
    shared.set(parent,lstatSync(parent,{bigint:true}).ctimeNs);
    if(dirname(parent)===parent)break;
  }
  const stat=fs.lstatSync;
  const spy=vi.spyOn(fs,'lstatSync').mockImplementation(((...args:Parameters<typeof stat>)=>{
    const value=stat(...args),stamp=typeof args[0]==='string'?shared.get(args[0]):undefined;
    if(value && stamp!==undefined && 'ctimeNs' in value)Object.assign(value,{ctimeNs:stamp});
    return value;
  }) as typeof stat);
  onTestFinished(()=>{spy.mockRestore();syncBuiltinESMExports();});syncBuiltinESMExports();
  const result=await producers.pinnedNodeVersionRunner(sha(readFileSync(node)))([node,"--version"],15000);
  expect(result).toEqual({code:0,stdout:Buffer.from(`${process.version}\n`),stderr:Buffer.alloc(0)});
});

test("the Node runner uses the verified path and a clean bounded command",async ctx=>{
  const f=installedFixture(ctx);
  vi.spyOn(childProcess,"spawn").mockImplementation(((file:string,args:readonly string[],options:{env:unknown;stdio:unknown[];timeout:number;killSignal:string})=>{
    expect(file).toBe(f.node);expect(args).toEqual(["--version"]);expect(options.env).toEqual({});
    expect(options.timeout).toBe(15000);expect(options.killSignal).toBe("SIGKILL");
    expect(options.stdio).toEqual(["ignore","pipe","pipe"]);
    const child=Object.assign(new EventEmitter(),{stdout:new EventEmitter(),stderr:new EventEmitter(),kill:()=>true});
    queueMicrotask(()=>{child.stdout.emit("data",Buffer.from("v22.19.0\n"));child.emit("close",0,null);});
    return child;
  }) as typeof childProcess.spawn);
  syncBuiltinESMExports();
  ctx.onTestFinished(()=>{vi.restoreAllMocks();syncBuiltinESMExports();});
  const result=await producers.pinnedNodeVersionRunner(f.base.nodeSha256)([f.node,"--version"],15000);
  expect(result).toEqual({code:0,stdout:Buffer.from("v22.19.0\n"),stderr:Buffer.alloc(0)});
});

test("the Node version probe refuses a bad exit or oversized output",async ctx=>{
  const f=installedFixture(ctx);
  await expect(producers.observeInstalled(f.site,f.base,async()=>({code:1,stdout:Buffer.alloc(0),stderr:Buffer.alloc(0)}))).rejects.toThrow();
  await expect(producers.observeInstalled(f.site,f.base,async()=>({code:0,stdout:Buffer.alloc(129,65),stderr:Buffer.alloc(0)}))).rejects.toThrow();
});

test("the Node version probe has a controlled deadline",async ctx=>{
  const f=installedFixture(ctx);vi.useFakeTimers();ctx.onTestFinished(()=>{vi.useRealTimers();});
  let started!:()=>void;const called=new Promise<void>(resolve=>{started=resolve;});
  const pending=producers.observeInstalled(f.site,f.base,()=>{started();return new Promise(()=>{});});
  await called;
  const rejected=expect(pending).rejects.toThrow("snapshot-probe-timeout");
  await vi.advanceTimersByTimeAsync(15000);await rejected;
});

test("manager inventory holds on missing, masked, mismatched and extra units",async()=>{
  const expected=section.managers as DeployMachinePolicy["managers"],route={coreId:"core",socket:"/fixture/core.sock"};
  const run=(options:{missing?:boolean;masked?:boolean;extra?:boolean}={})=>async(argv:readonly string[],timeout:number)=>{
    expect(timeout).toBeLessThanOrEqual(15000);
    expect(argv.slice(0,2)).toEqual(["/usr/bin/systemctl","--user"]);
    const listed=`${expected[0].id} enabled\n${options.extra?"spider-rogue.service enabled\n":""}`;
    const out=argv[2]==="show" ? `Id=${expected[0].id}\nLoadState=${options.missing?"not-found":"loaded"}\nActiveState=inactive\nMainPID=0\nFragmentPath=/fixture/unit\nUnitFileState=${options.masked?"masked":"enabled"}\n` : listed;
    return {code:0,stdout:Buffer.from(out),stderr:Buffer.alloc(0)};
  };
  const observe=(opts:{missing?:boolean;masked?:boolean;extra?:boolean}={})=>producers.observeManagerInventory("linux",501,expected,route,run(opts));
  expect(producers.matchManagerInventory(expected,await observe())).toBe(true);
  expect(producers.matchManagerInventory(expected,await observe({missing:true}))).toBe(false);
  expect(producers.matchManagerInventory(expected,await observe({masked:true}))).toBe(false);
  expect(producers.matchManagerInventory(expected,await observe({extra:true}))).toBe(false);
  const changed=structuredClone(expected);changed[0].owner=502;
  expect(producers.matchManagerInventory(changed,await observe())).toBe(false);
  changed[0].owner=501;changed[0].route.coreId="other";
  expect(producers.matchManagerInventory(changed,await observe())).toBe(false);
  const forged=await observe();
  expect(producers.matchManagerInventory(expected,{...forged,platform:"other"} as unknown as typeof forged)).toBe(false);
  expect(producers.matchManagerInventory(expected,{...forged,units:[{...forged.units[0],unexpected:true}]} as unknown as typeof forged)).toBe(false);
});

test('ignores unrelated escaped systemd units before validating their names',async()=>{
  const expected=section.managers as DeployMachinePolicy['managers'],route={coreId:'core',socket:'/fixture/core.sock'};
  const run=async(argv:readonly string[])=>({code:0,stderr:Buffer.alloc(0),stdout:Buffer.from(argv[2]==='show'
    ? `Id=${expected[0].id}\nLoadState=loaded\nActiveState=inactive\nMainPID=0\nFragmentPath=/fixture/unit\nUnitFileState=enabled\n`
    : `app-at\\x2dspi.service enabled\n${expected[0].id} enabled\n`)});
  expect(producers.matchManagerInventory(expected,await producers.observeManagerInventory('linux',501,expected,route,run))).toBe(true);
});

test("an active systemd timer does not require a process ID",async()=>{
  const expected:DeployMachinePolicy["managers"]=[{kind:"systemd",id:"spider-retry.timer",owner:501,route:{coreId:"core",socket:"/fixture/core.sock"}}];
  const run=async(argv:readonly string[])=>({code:0,stderr:Buffer.alloc(0),stdout:Buffer.from(argv[2]==="show" ?
    "Id=spider-retry.timer\nLoadState=loaded\nActiveState=active\nMainPID=0\nFragmentPath=/fixture/retry.timer\nUnitFileState=enabled\n" :
    "spider-retry.timer enabled\n")});
  const observed=await producers.observeManagerInventory("linux",501,expected,expected[0].route,run);
  expect(producers.matchManagerInventory(expected,observed)).toBe(true);
});

test("an implicit systemd unit name never reaches the runner",async()=>{
  const expected=structuredClone(section.managers) as DeployMachinePolicy["managers"];
  expected[0].id="spider-roam-supervisor";let calls=0;
  const run=async()=>{calls++;return {code:0,stdout:Buffer.alloc(0),stderr:Buffer.alloc(0)};};
  await expect(producers.observeManagerInventory("linux",501,expected,{coreId:"core",socket:"/fixture/core.sock"},run)).rejects.toThrow();
  expect(calls).toBe(0);
});

test("launchd observations use the exact domain and detect additional spider jobs",async()=>{
  const expected:DeployMachinePolicy["managers"]=[{kind:"launchd",id:"com.spider.roam.hub",owner:501,route:{coreId:"core",socket:"/fixture/core.sock"}}];
  const route={coreId:"core",socket:"/fixture/core.sock"};
  const run=(extra:boolean)=>async(argv:readonly string[],timeout:number)=>{
    expect(timeout).toBeLessThanOrEqual(15000);expect(argv[0]).toBe("/bin/launchctl");
    const output=argv[1]==="list" ? `PID Status Label\n- 0 ${expected[0].id}\n${extra?"- 0 com.spider.rogue\n":""}` :
      argv[1]==="print-disabled" ? "disabled services = {\n}\n" :
      `gui/501/${expected[0].id} = {\n\tpath = /fixture/job.plist\n\tstate = waiting\n}\n`;
    if(argv[1]==="print") expect(argv).toEqual(["/bin/launchctl","print",`gui/501/${expected[0].id}`]);
    return {code:0,stdout:Buffer.from(output),stderr:Buffer.alloc(0)};
  };
  expect(producers.matchManagerInventory(expected,await producers.observeManagerInventory("darwin",501,expected,route,run(false),"/fixture"))).toBe(true);
  expect(producers.matchManagerInventory(expected,await producers.observeManagerInventory("darwin",501,expected,route,run(true),"/fixture"))).toBe(false);
});

test('reads only the top-level fields of real launchctl print output',async()=>{
  const expected:DeployMachinePolicy['managers']=[{kind:'launchd',id:'com.spider.roam.hub',owner:501,route:{coreId:'core',socket:'/fixture/core.sock'}}];
  const print=(top:string)=>`gui/501/${expected[0].id} = {\n\tactive count = 1\n\tpath = /fixture/job.plist\n\ttype = LaunchAgent\n${top}\n\tendpoints = {\n\t\t"com.spider.x" = {\n\t\t\tport = 0x1\n\t\t\tstate = active\n\t\t}\n\t}\n\tevent channels = {\n\t\t"com.apple.fsevents.matching" = {\n\t\t\tstate = active\n\t\t\tpath = /elsewhere\n\t\t}\n\t}\n}\n`;
  const observe=(top:string)=>producers.observeManagerInventory('darwin',501,expected,expected[0].route,async argv=>{
    const output=argv[1]==='list'?`PID\tStatus\tLabel\n12\t0\t${expected[0].id}\n`:argv[1]==='print-disabled'?'\tdisabled services = {\n\t}\n':print(top);
    return {code:0,stdout:Buffer.from(output),stderr:Buffer.alloc(0)};
  },'/fixture');
  const seen=await observe('\tstate = running\n\tpid = 12');
  expect(seen.units).toEqual([{id:expected[0].id,loaded:true,active:true,pid:12,fragment:'/fixture/job.plist',unitFileState:'loaded'}]);
  await expect(observe('\tstate = running\n\tpid = 12\n\tstate = waiting')).rejects.toThrow('snapshot-managers');
  await expect(observe('\tstate = running')).rejects.toThrow('snapshot-managers');
});

test('ignores malformed unrelated launchd rows without probing their definitions',async()=>{
  const expected:DeployMachinePolicy['managers']=[{kind:'launchd',id:'com.spider.roam.hub',owner:501,route:{coreId:'core',socket:'/fixture/core.sock'}}];
  const calls:string[][]=[];
  const observe=async(extra:string,disabled:string)=>producers.observeManagerInventory('darwin',501,expected,expected[0].route,async argv=>{
    calls.push([...argv]);
    const output=argv[1]==='list'?`PID Status Label\n- 0 ${expected[0].id}\n${extra}\n`:
      argv[1]==='print-disabled'?`disabled services = {\n${disabled}\n}\n`:
      `gui/501/${expected[0].id} = {\n path = /fixture/job.plist\n state = waiting\n}\n`;
    return {code:0,stdout:Buffer.from(output),stderr:Buffer.alloc(0)};
  },'/fixture');
  expect(producers.matchManagerInventory(expected,await observe('- 0 org.example.agent extra','"org.example.agent" => malformed'))).toBe(true);
  expect(calls.some(argv=>argv.some(value=>value.includes('org.example.agent')))).toBe(false);
  await expect(observe('- 0 com.spider.unknown extra','')).rejects.toThrow('snapshot-managers');
  await expect(observe('', '"com.spider.unknown => malformed')).rejects.toThrow('snapshot-managers');
});

test("disabled launchd registrations cannot hide an extra or expected manager",async()=>{
  const expected:DeployMachinePolicy["managers"]=[{kind:"launchd",id:"com.spider.roam.hub",owner:501,route:{coreId:"core",socket:"/fixture/core.sock"}}];
  const route=expected[0].route;
  const observe=(disabled:string)=>producers.observeManagerInventory("darwin",501,expected,route,async argv=>{
    const output=argv[1]==="list" ? `PID Status Label\n- 0 ${expected[0].id}\n` : argv[1]==="print-disabled" ?
      `disabled services = {\n${disabled}\n}\n` : `gui/501/${expected[0].id} = {\n path = /fixture/job.plist\n state = waiting\n}\n`;
    return {code:0,stdout:Buffer.from(output),stderr:Buffer.alloc(0)};
  },"/fixture");
  expect(producers.matchManagerInventory(expected,await observe(''))).toBe(true);
  expect(producers.matchManagerInventory(expected,await observe(' "com.spider.rogue" => disabled'))).toBe(false);
  expect(producers.matchManagerInventory(expected,await observe(' "com.spider.roam.hub" => disabled'))).toBe(false);
});

test("an unrecognized manager state cannot be accepted as inactive",async()=>{
  const expected=section.managers as DeployMachinePolicy["managers"],route={coreId:"core",socket:"/fixture/core.sock"};
  const run=async(argv:readonly string[])=>({code:0,stderr:Buffer.alloc(0),stdout:Buffer.from(argv[2]==="show" ?
    `Id=${expected[0].id}\nLoadState=loaded\nActiveState=failed\nMainPID=0\nFragmentPath=/fixture/unit\nUnitFileState=enabled\n` : `${expected[0].id} enabled\n`)});
  await expect(producers.observeManagerInventory("linux",501,expected,route,run)).rejects.toThrow();
});

test("missing and symlinked approved roots cannot produce identities",({onTestFinished})=>{
  const dir=mkdtempSync(join(tmpdir(),"producer-roots-"));
  onTestFinished(()=>rmSync(dir,{recursive:true,force:true}));
  const real=join(dir,"real"),link=join(dir,"link");mkdirSync(real);symlinkSync(real,link);
  expect(()=>producers.observeApprovedRoots([join(dir,"missing")])).toThrow();
  expect(()=>producers.observeApprovedRoots([link])).toThrow();
});

test("launchd inventory parses only matching Spider plists and requires the exact Label",async({onTestFinished})=>{
  const home=realpathSync(mkdtempSync(join(tmpdir(),"dormant-")));
  onTestFinished(()=>rmSync(home,{recursive:true,force:true}));
  const dir=join(home,"Library/LaunchAgents"),file=join(dir,"com.spider.dormant.plist");
  mkdirSync(dir,{recursive:true});writeFileSync(file,"binary plist",{mode:0o600});
  writeFileSync(join(dir,'other.plist'),'not a plist',{mode:0o600});
  const route={coreId:"core",socket:"/fixture/core.sock"};
  const expected:DeployMachinePolicy["managers"]=[{kind:"launchd",id:"com.spider.dormant",owner:501,route}];
  const observe=(label:string)=>producers.observeManagerInventory("darwin",501,expected,route,async argv=>{
    if(argv[0]==="/usr/bin/plutil")expect(argv).toEqual(["/usr/bin/plutil","-extract","Label","raw","-o","-","--",file]);
    const output=argv[1]==="list"?"PID Status Label\n":argv[1]==="print-disabled"?"disabled services = {\n}\n":`${label}\n`;
    return {code:0,stdout:Buffer.from(output),stderr:Buffer.alloc(0)};
  },dir);
  const actual=await observe(expected[0].id);
  expect(actual.units[0]).toMatchObject({loaded:false,active:false,fragment:file,unitFileState:"dormant"});
  expect(producers.matchManagerInventory(expected,actual)).toBe(true);
  await expect(observe('com.spider.extra')).rejects.toThrow('snapshot-managers');
  await expect(observe('')).rejects.toThrow('snapshot-managers');
  const original=fs.lstatSync.bind(fs);
  const spy=vi.spyOn(fs,'lstatSync').mockImplementation(((path:fs.PathLike,...args:unknown[])=>{
    const info=Reflect.apply(original,fs,[path,...args]) as object;
    return String(path)===file && (args[0] as {bigint?:boolean})?.bigint
      ? Object.assign(Object.create(info),{uid:0n}) : info;
  }) as typeof fs.lstatSync);
  syncBuiltinESMExports();
  try {await expect(observe(expected[0].id)).rejects.toThrow('snapshot-managers');}
  finally {spy.mockRestore();syncBuiltinESMExports();}
  const target=join(dir,'target');renameSync(file,target);symlinkSync(target,file);
  await expect(observe(expected[0].id)).rejects.toThrow('snapshot-managers');
});

test("the site rechecks the old tree pin and static inspection without executing the CLI",async ctx=>{
  const f=installedFixture(ctx),run="00000000-0000-4000-8000-000000000001";
  const probe=async(argv:readonly string[])=>{
    expect(argv).toEqual([f.node,"--version"]);
    return {code:0,stdout:Buffer.from("v22.19.0\n"),stderr:Buffer.alloc(0)};
  };
  const runner=vi.spyOn(producers,'pinnedNodeVersionRunner').mockReturnValue(probe);
  ctx.onTestFinished(()=>runner.mockRestore());
  const {pin,inspection}=await producers.observeInstalled(f.site,f.base,probe);
  const snapshot={...f.base,loader:f.loader,loaderSha256:sha(Buffer.from(f.active)),activeBuild:fixtureBuild.join('\n'),staticInspection:inspection};
  await expect(inspectLegacyInstall(f.site,pin,snapshot,run)).resolves.toEqual({build:fixtureBuild,treeSha256:pin.treeSha256});
  await expect(inspectLegacyInstall(f.site,{...pin,treeSha256:'b'.repeat(64)},snapshot,run)).rejects.toThrow('trial-tree-mismatch');
  await expect(inspectLegacyInstall(f.site,pin,{...snapshot,staticInspection:{...inspection,nodeVersion:'v21.0.0'}},run)).rejects.toThrow('trial-inspection-mismatch');
});

test('requires each channel and refuses malformed, duplicate or foreign-owner trigger pins',()=>{
  const trigger={id:'job.timer',definitionSha256:'a'.repeat(64),action:'inhibit',owner:501};
  const channels=idleRestarters().channels;
  function parse(restarters:unknown){return parseDeployPolicy(bytes({v:2,machines:{[machine]:{...section,restarters}}}));}
  for(const name of Object.keys(channels)){
    const partial={...channels};Reflect.deleteProperty(partial,name);
    expect(()=>parse({channels:partial})).toThrow();
  }
  for(const timer of [[trigger,trigger],[{...trigger,owner:2}],[{...trigger,action:'ignore'}],[{...trigger,definitionSha256:'short'}]])
    expect(()=>parse({channels:{...channels,timer}})).toThrow();
  expect(parse({channels:{...channels,timer:[trigger]}}).machines[machine].restarters.channels.timer).toEqual([trigger]);
});

test('the hub baseline is enabled and running unless explicitly left disabled',()=>{
  const id='com.spider.roam.hub-v0',route={coreId:'core',socket:'/fixture/core.sock'},manager={kind:'launchd' as const,id,owner:501,route};
  const unit={id,loaded:true,active:true,pid:22,fragment:'/fixture/hub.plist',unitFileState:'loaded'};
  const observation={platform:'darwin' as const,uid:501,route,listed:[id],units:[unit]};
  expect(producers.matchManagerInventory([manager],observation)).toBe(true);
  expect(producers.matchManagerInventory([manager],{...observation,units:[{...unit,active:false,pid:null}]})).toBe(false);
  const disabled={...observation,units:[{...unit,unitFileState:'disabled',active:false,pid:null,loaded:false}]};
  expect(producers.matchManagerInventory([manager],disabled)).toBe(false);
  expect(producers.matchManagerInventory([{...manager,action:'leave',baseline:'disabled'}],disabled)).toBe(true);
  expect(producers.matchManagerInventory([{...manager,action:'leave',baseline:'disabled'}],observation)).toBe(false);
});


test('site policy binds each unique owner probe and its bounded retry budget',()=>{
  const command={path:'/opt/bin/idle',argv:['--read-only'],sha256:'a'.repeat(64)};
  const probe={session:piSessionId(),command,timeoutMs:2000,deferMs:1000,maxDefers:3};
  const policy=(quiesce:unknown)=>bytes({v:2,machines:{[machine]:{...section,quiesce}}});
  const good=policy([probe]);
  expect(parseDeployPolicy(good).machines[machine].quiesce).toEqual([probe]);
  expect(()=>reservePolicy(policy([{...probe,maxDefers:2}]),sha(good),[machine])).toThrow();
  for(const bad of [null,[probe,probe],...[{session:'other'},{timeoutMs:0},{deferMs:-1},{maxDefers:1.5},{maxDefers:1000000},
      {extra:true},...[{path:'relative'},{path:'/opt/../probe'},{sha256:'bad'},{argv:['bad\0arg']},{argv:[1]},{shell:true}].map(v=>({command:{...command,...v}}))]
    .map(change=>[{...probe,...change}])])expect(()=>parseDeployPolicy(policy(bad))).toThrow(/reserve-invalid|invalid-input/);
});

test('ten launches share one rolling exit wait and a cumulative probe budget',()=>{
  const command={path:'/opt/bin/idle',argv:[],sha256:'a'.repeat(64)};
  const probe={session:piSessionId(),command,timeoutMs:5000,deferMs:20000,maxDefers:2};
  const launches=Array.from({length:10},(_,i)=>({session:i?piSessionId():probe.session,router:i===0,sha256:command.sha256}));
  const check=(quiesce:unknown)=>parseDeployPolicy(bytes({v:2,machines:{[machine]:{...section,launches,quiesce}}}));
  expect(check([probe]).machines[machine]).toMatchObject({quiesce:[probe],launches});
  // 55s + 40s of probes leave exactly 10s for the site and 15s for the next exit.
  const other={...probe,session:launches[1].session,timeoutMs:10000,maxDefers:1};
  expect(check([probe,other]).machines[machine].quiesce).toEqual([probe,other]);
  expect(()=>check([probe,{...other,deferMs:20001}])).toThrow(/quiesce/);
  expect(()=>check([{...probe,timeoutMs:30000,maxDefers:1,deferMs:35001}])).toThrow(/quiesce/);
});
