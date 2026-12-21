import {verifiedBox} from '../deploy-publication-peers';
import { createHash } from "node:crypto";
import { chmodSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { expect, onTestFinished, test } from "vitest";
import { deployFakes } from "./deploy-fakes";
import { actionId, artifactPath, canonicalJson, type Request, type Site } from "../deploy-wire";
import { createInstalledVerifier, type InstalledPorts } from "../deploy-installed";

const hash = (bytes: string | Buffer) => createHash("sha256").update(bytes).digest("hex");
function replace(file:string, value:string):void { const next = `${file}.next`; writeFileSync(next,value,{mode:0o600,flag:"wx"}); renameSync(next,file); }
function fixture() {
  const root = mkdtempSync(join(tmpdir(), "installed-"));
  onTestFinished(() => rmSync(root, {recursive:true,force:true}));
  const site:Site = {...deployFakes().site,root,agentDir:join(root,"agent"),runDir:join(root,"runs")};
  const run = "00000000-0000-4000-8000-000000000003", origin = "b".repeat(64), specSha256 = "a".repeat(64), archiveSha256 = "c".repeat(64);
  const dest = join(root,"runtime","spider-releases",archiveSha256);
  const put = (file:string, value:string, mode = 0o600) => { mkdirSync(dirname(file),{recursive:true,mode:0o700}); writeFileSync(file,value,{mode}); };
  const marker = "SPIDER_BUILD_ID=abcdef0@2026-01-01T00:00:03.000Z v1.0.0", commit = "SPIDER_BUILD_COMMIT=abcdef0" + "0".repeat(33);
  const files:Record<string,string> = {
    "package.json":'{"name":"@guru-irl/spider","version":"1.0.0"}', "npm-shrinkwrap.json":"{}",
    "dist/extension.js":`// ${marker}\n// ${commit}\n`, "dist/extension.js.ready":marker+"\n",
    "dist/roam/cli-main.mjs":'"spider-box-pi-pin:1.2.3"', "dist/roam/cli.mjs":"cli", "dist/intercom/broker.mjs":"broker",
    "node_modules/better-sqlite3/build/Release/better_sqlite3.node":"new native",
    "node_modules/sqlite-vec-linux-x64/vec0.so":"vector native",
  };
  for (const [name,value] of Object.entries(files)) put(join(dest,name),value,name === "dist/roam/cli.mjs" ? 0o700 : 0o600);
  const entries = ["dist/roam/cli-main.mjs","dist/roam/cli.mjs"].map(path => ({path,sha256:hash(files[path])}));
  const releaseSha256 = hash(JSON.stringify({entries,version:"1.0.0"}));
  const rows = Object.entries(files).sort(([a],[b]) => a < b ? -1 : 1).map(([path,value]) => ({path,size:Buffer.byteLength(value),sha256:hash(value),exec:path === "dist/roam/cli.mjs"}));
  const inventory = rows.filter(row => row.path.startsWith("node_modules/")).map(row => ({...row,version:"1.0.0"}));
  const platform = {os:"linux",arch:"x64",abi:"127",node:"22.19.0",nodeSha256:hash("node"),archiveSha256,bytes:1024,sha256:"d".repeat(64),
    lockSha256:hash(files["npm-shrinkwrap.json"]),inventorySha256:hash(JSON.stringify(inventory)),inventory,native:inventory};
  const tree = {version:1,archiveSha256,releaseSha256,platform,files:rows};
  const treeBytes = Buffer.from(canonicalJson(tree)), workerSha256 = hash(treeBytes);
  const from = {run,action:origin,slot:"in"}, ref = {name:"tree.json",sha256:workerSha256,bytes:treeBytes.length};
  mkdirSync(join(site.runDir,run,origin,"in"),{recursive:true,mode:0o700});
  writeFileSync(artifactPath(site,run,origin,"in",ref.name),treeBytes,{mode:0o600});
  const releaseBytes = Buffer.from(canonicalJson({version:1,archiveSha256,releaseSha256,build:`${marker}\n${commit}`,pi:"1.2.3",lockSha256:platform.lockSha256,readyAt:100,schema:14,entries:[]}));
  const releaseRef = {name:"manifest.json",sha256:hash(releaseBytes),bytes:releaseBytes.length};
  writeFileSync(artifactPath(site,run,origin,"in",releaseRef.name),releaseBytes,{mode:0o600});
  const pointer = join(root,"roam","active-release.json"), shim = join(site.agentDir,"extensions","spider.ts");
  const launcher = join(root,"bin","pi-launcher"), service = join(root,"service","spider.service"), settings = join(site.agentDir,"settings.json"), node = join(root,"bin","node"), cli = join(root,"bin","spider");
  put(pointer,JSON.stringify(dest)); put(shim,"expected shim"); put(launcher,"expected launcher"); put(service,"expected service"); put(settings,"settings"); put(node,"node",0o700); chmodSync(node,0o700);
  symlinkSync(join(dest,"dist/roam/cli.mjs"),cli);
  const pin = (path:string) => ({path,sha256:hash(readFileSync(path))});
  const input = {version:1,generation:4,archiveSha256,workerSha256,releaseSha256,build:`${marker}\n${commit}`,piVersion:"1.2.3",homes:[],installedRoot:dest,
    manifest:{artifact:ref,from},releaseManifest:{artifact:releaseRef,from},pointer:pin(pointer),shim:pin(shim),launcher:pin(launcher),service:pin(service),settings:pin(settings),node:pin(node),cli:{path:cli}};
  const q:Request = {version:1,run,target:site.machine,parent:run,ordinal:1,revision:1,intentAt:100,step:"verify",verb:"verify",role:"observe",nonce:"00000000-0000-4000-8000-000000000004",specSha256,workerSha256,inputsSha256:null,input:{name:"spec.json",sha256:specSha256,bytes:100},action:actionId(run,site.machine,"verify",specSha256,1)};
  let restarts = 0;
  const ports:InstalledPorts = {
    readInputs<T>(_site:Site,_q:Request,parse:(value:unknown)=>T):T {
      const bytes = readFileSync(artifactPath(site,run,origin,"in",ref.name));
      if (bytes.length !== ref.bytes || hash(bytes) !== ref.sha256) throw Error("bad-input");
      return parse(structuredClone(input));
    },
    parseManifest(bytes) {return JSON.parse(bytes.toString("utf8"));},
    async verifyLaunchBinding(_site,details) {return details.service.path === service && details.launcher.path === launcher && details.cli.path === cli;},
    async verifyPublication() {return true;},
    async verifyHubBinding(actualSite,details,bytes) {
      const record = JSON.parse(bytes.toString("utf8"));
      return actualSite.role === "hub" && details.installedRoot === dest && record.archiveSha256 === details.archiveSha256 && record.manifestSha256 === details.releaseManifest.artifact.sha256 && record.recordSha256 === "f".repeat(64);
    },
    async verifyReleaseTree(actualSite,stage,pkg) {
      try {
        if (actualSite.machine !== site.machine || pkg !== dest || stage.manifest.artifact.sha256 !== workerSha256 || stage.node.sha256 !== hash("node") ||
            hash(readFileSync(stage.node.path)) !== stage.node.sha256 || !(lstatSync(stage.node.path).mode & 0o111)) throw Error("bad-stage");
        for (const [name,value] of Object.entries(files)) {
          const file = join(pkg,name), stat = lstatSync(file), mode = name === "dist/roam/cli.mjs" ? 0o700 : 0o600;
          if (!stat.isFile() || (stat.mode & 0o777) !== mode || hash(readFileSync(file)) !== hash(value)) throw Error("changed-tree");
        }
        return {ok:true};
      } catch {return {ok:false,reason:"stage-unverified"};}
    },
    async offline() {return {homes:[],censusAt:Date.now()};},
    async native() {return true;},
    async fence() {return true;},
  };
  const verifier = createInstalledVerifier(ports);
  return {site,q,input,verifier,ports,files,dest,get restarts() {return restarts;},restart() {restarts++;}};
}

test("the hub verifies its publication record instead of parsing a box pointer", async () => {
  const f = fixture(), hub = {...f.site,role:"hub" as const}, pointer = join(f.site.root,"roam","deploy","published-test.json");
  mkdirSync(dirname(pointer),{recursive:true,mode:0o700});
  const bytes = Buffer.from(JSON.stringify({archiveSha256:f.input.archiveSha256,manifestSha256:f.input.releaseManifest.artifact.sha256,recordSha256:"f".repeat(64)}));
  writeFileSync(pointer,bytes,{mode:0o600}); f.input.pointer = {path:pointer,sha256:hash(bytes)};
  await expect(f.verifier.observeInstalled(hub,f.q,f.q.nonce)).resolves.toBeDefined();
  f.ports.verifyHubBinding = async () => false;
  await expect(f.verifier.observeInstalled(hub,f.q,f.q.nonce)).rejects.toThrow();
});

test("a decoy service path cannot stand in for the installed service", async () => {
  const f = fixture(), decoy = join(f.site.root,"decoy-service");
  writeFileSync(decoy,"expected service",{mode:0o600});
  replace(f.input.service.path,"changed actual service");
  f.input.service = {path:decoy,sha256:hash(readFileSync(decoy))};
  await expect(f.verifier.observeInstalled(f.site,f.q,f.q.nonce)).rejects.toThrow();
});

test("a decoy pointer cannot stand in for the box active pointer", async () => {
  const f = fixture();
  const decoy = join(f.site.root,"decoy.json"); writeFileSync(decoy,JSON.stringify(f.dest),{mode:0o600});
  replace(f.input.pointer.path,JSON.stringify("/wrong"));
  f.input.pointer = {path:decoy,sha256:hash(readFileSync(decoy))};
  await expect(f.verifier.observeInstalled(f.site,f.q,f.q.nonce)).rejects.toThrow();
});

test("the release-copy adapter rejects a changed Node executable", async () => {
  const f = fixture();
  await expect(f.verifier.observeInstalled(f.site,f.q,f.q.nonce)).resolves.toBeDefined();
  replace(f.input.node.path,"different node");
  await expect(f.verifier.observeInstalled(f.site,f.q,f.q.nonce)).rejects.toThrow();
});

test("release-copy executable flags are verified even when file bytes match", async () => {
  const f = fixture();
  await expect(f.verifier.observeInstalled(f.site,f.q,f.q.nonce)).resolves.toBeDefined();
  chmodSync(join(f.dest,"dist/roam/cli.mjs"),0o600);
  await expect(f.verifier.observeInstalled(f.site,f.q,f.q.nonce)).rejects.toThrow();
});

test("manifest identity is checked independently of the installed tree", async () => {
  const f = fixture(), parse = f.ports.parseManifest;
  f.ports.parseManifest = bytes => ({...parse(bytes),pi:"2.0.0"});
  await expect(f.verifier.observeInstalled(f.site,f.q,f.q.nonce)).rejects.toThrow();
});

test("a stale offline census cannot authorize verification", async () => {
  const f = fixture();
  f.ports.offline = async () => ({homes:[],censusAt:1});
  await expect(f.verifier.observeInstalled(f.site,f.q,f.q.nonce)).rejects.toThrow();
});

test("accepts the exact direct release CLI when the launch binding verifies it",async()=>{
  const f=fixture(); f.input.cli.path=join(f.dest,"dist/roam/cli.mjs");
  f.ports.verifyLaunchBinding=async(_site,input)=>input.cli.path===f.input.cli.path;
  await expect(f.verifier.observeInstalled(f.site,f.q,f.q.nonce)).resolves.toBeDefined();
});

test("matching bytes can be independently observed after an installer failure", async () => {
  const f = fixture();
  const install = async () => {throw Error("reply lost");};
  await expect(install()).rejects.toThrow();
  await expect(f.verifier.observeInstalled(f.site,f.q,f.q.nonce)).resolves.toBeDefined();
});

test("a failed installed-path native probe holds even with matching files", async () => {
  const f = fixture(); f.ports.native = async () => false;
  await expect(f.verifier.observeInstalled(f.site,f.q,f.q.nonce)).rejects.toThrow();
});

test("the install action can be independently read back before verification", async () => {
  const f = fixture();
  const q = {...f.q,step:"install" as const,verb:"install" as const,action:actionId(f.q.run,f.site.machine,"install",f.q.input.sha256,f.q.ordinal)};
  await expect(f.verifier.observeInstalled(f.site,q,q.nonce)).resolves.toMatchObject({action:q.action,target:f.site.machine});
});

test.each(["javascript", "ready marker", "shim", "launcher", "service", "settings", "pointer"] as const)("changed %s cannot pass the independent readback", async kind => {
  const f = fixture();
  await expect(f.verifier.observeInstalled(f.site,f.q,f.q.nonce)).resolves.toBeDefined();
  const file = kind === "javascript" ? join(f.dest,"dist/intercom/broker.mjs") : kind === "ready marker" ? join(f.dest,"dist/extension.js.ready") : f.input[kind].path;
  if (kind === "pointer") replace(file,JSON.stringify(f.dest)+" ");
  else replace(file,"changed");
  await expect(f.verifier.observeInstalled(f.site,f.q,f.q.nonce)).rejects.toThrow();
});

test("correct pointer with an old native module holds before any restart", async () => {
  const f = fixture();
  const outcome = async () => f.verifier.observeInstalled(f.site,f.q,f.q.nonce).then(() => "continue",() => "hold");
  expect(await outcome()).toBe("continue");
  replace(join(f.dest,"node_modules/better-sqlite3/build/Release/better_sqlite3.node"),"old native");
  const result = await outcome();
  if (result === "continue") f.restart();
  expect(result).toBe("hold");
  expect(f.restarts).toBe(0);
});

test('hub publication derives a route only from the successful box verification claim and its pinned inputs',()=>{
  const {site,q,input}=fixture(),{run,target,action,workerSha256,specSha256}=q;
  const hub={...site,role:'hub' as const,machine:'00000000-0000-4000-8000-000000000009'};
  const installedRoot=join(site.root,'spider-releases',input.archiveSha256,'node_modules/@guru-irl/spider');
  const cli=join(installedRoot,'dist/roam/cli.mjs');
  const data=canonicalJson({...input,installedRoot,cli:{path:cli}});
  const launchSha256=hash(canonicalJson({launcher:input.launcher.sha256,service:input.service.sha256,node:input.node.sha256,cli}));
  const claim=canonicalJson({run,step:'verify',revision:q.revision,specSha256,filesSha256:workerSha256,launchSha256,
    settingsSha256:input.settings.sha256,generation:input.generation,releaseSha256:input.releaseSha256,shimSha256:input.shim.sha256,
    pointerSha256:input.pointer.sha256,native:{ok:true,launchSha256}})+'\n';
  const document=join(site.runDir,run,`${action}.inputs`),file=join(site.runDir,run,'evidence',action,'act','claim.json');
  mkdirSync(dirname(file),{recursive:true,mode:0o700});replace(file,claim);replace(document,data);
  const row={revision:q.revision,intent:{step:'verify',target,action},inputsSha256:hash(data),result:{kind:'success',digest:hash(claim)}};
  const spec={run,hub:hub.machine,archiveSha256:input.archiveSha256,releaseSha256:input.releaseSha256,cut:{mode:'apply'},
    workers:{[target]:workerSha256},generations:{[target]:input.generation},settings:{[target]:input.settings.sha256}};
  const history=[row];
  const state={spec,specSha256,targets:[{target,history}]} as unknown as import('../fleet-migration').MigrationState;
  const peer={machineId:target,alias:'remote',core:'pinned',node:input.node.path,pi:'/bin/pi',globalRoot:site.root,cli:'/old'};
  const check=()=>verifiedBox(hub,state,target,{peer,route:peer});
  expect(check()).toEqual({after:{peer:{...peer,cli},route:{...peer,cli}},proof:{from:{run,action,slot:'act'},artifact:{name:'claim.json',bytes:Buffer.byteLength(claim),sha256:hash(claim)}}});
  replace(document,data+' ');expect(check).toThrow('peer-unverified');replace(document,data);
  replace(file,claim+' ');expect(check).toThrow('peer-unverified');replace(file,claim);
  history.push({...row,intent:{...row.intent,action:hash('second verify')}});
  expect(check).toThrow('peer-unverified');
  history.pop();
  row.result.kind='failed';expect(check).toThrow('peer-unverified');
});
