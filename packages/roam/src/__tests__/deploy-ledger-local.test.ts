import {helperPins} from './deploy-helper-fixture';
import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import { chmodSync, copyFileSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { dirname, join } from "node:path";
import nodeUrl from "node:url";
import { afterAll, beforeAll, expect, it, onTestFinished, vi } from "vitest";
import { openDb, openDbReadOnly } from "@spider/db-core";
import { canonicalScopedJson } from "@spider/db-core/roam/scoped-prefix";
import { evidenceDigest } from "@spider/db-core/roam/upgrade-evidence";
import type { HomeProof } from "@spider/db-core/roam/upgrade-contracts";
import { HUB, WORK_KEY } from "../../../db-core/src/__tests__/fixtures/upgrade-plan";
import { createReplica as legacyReplica } from "../../../db-core/src/__tests__/roam-v14-replica";
import { writeLocal } from "@spider/db-core/roam/local-state";
import { collectOffline, type SourceList } from "../ledger-upgrade-inventory";
import { openJournal } from "../journal";
import { confirmedFiles } from "../ledger-upgrade-check";
import { confirmedManifest, runLedgerUpgradeCli } from "../ledger-upgrade";
import { createLocal, createOrderedLocal, type LedgerPlan, type LocalCut, type LocalPorts, type Unit } from "../deploy-ledger-local";
import { orderLedger } from "../deploy-ledger-order";
import { bindLocalWritePorts, createApplyProviders, type WritePorts } from "../deploy-ledger-apply";
import type { Cut } from "../deploy-migration";
import { canonicalJson, type Artifact, type Request, type Site } from "../deploy-wire";

const runId = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const digest = (bytes: string | Buffer) => createHash("sha256").update(bytes).digest("hex");
const ref = (name:string, bytes:string):Artifact => ({name,sha256:digest(bytes),bytes:Buffer.byteLength(bytes)});
const archivedScript = nodeUrl.fileURLToPath(new URL("../../../db-core/src/__tests__/fixtures/ledger-v14-process.mjs",import.meta.url));
type ArchiveFile = {mode:string;scope:string;machineId:string;file:string;version:number};
let seeds:ArchiveFile[] = [], seedRoot = "";
const repoSeeds = new Map<string,string>(), seedHashes = new Map<string,string>();

beforeAll(() => {
  seedRoot = mkdtempSync(join(process.env.SPIDER_GLOBAL_ROOT!,"local-seeds-"));
  const exchange = join(seedRoot,"exchange"); mkdirSync(exchange);
  const child = spawnSync(process.execPath,[archivedScript,process.env.LEDGER_V14_SOURCE!,exchange,"exchange","presync"],{encoding:"utf8"});
  if (child.error) throw child.error;
  expect(child.status,child.stderr).toBe(0);
  seeds = JSON.parse(child.stdout) as ArchiveFile[];
  expect(seeds).toHaveLength(10);
  for (const {machineId} of seeds.filter(row => row.scope === "global")) {
    const replica = legacyReplica("repo",machineId,() => {}), file = join(seedRoot,`${machineId}.db`);
    try {
      replica.db.exec(`UPDATE roam_meta SET store_key='repo:fixture-repo',capture_enabled=1;
        CREATE TABLE todos (id INTEGER PRIMARY KEY, session_id TEXT NOT NULL, seq INTEGER NOT NULL,
        uuid TEXT, text TEXT NOT NULL, done INTEGER NOT NULL, created_at INTEGER NOT NULL, updated_at INTEGER);
        INSERT INTO todos VALUES (7,'parent',7,'${"c".repeat(32)}','Repo original',0,10,NULL);
        INSERT INTO todos VALUES (8,'parent',8,'${"d".repeat(32)}','Repo done',1,11,12)`);
      replica.db.close();
      copyFileSync(join(replica.root,"store.db"),file);
    } finally { replica.close(); }
    repoSeeds.set(machineId,file);
  }
  for (const file of [...seeds.map(seed => seed.file),...repoSeeds.values()]) {
    chmodSync(file,0o400);
    seedHashes.set(file,digest(readFileSync(file)));
  }
});
afterAll(() => {
  try { for (const [file,hash] of seedHashes) expect(digest(readFileSync(file))).toBe(hash); }
  finally { if (seedRoot) rmSync(seedRoot,{recursive:true,force:true}); }
});

// The historical process creates immutable exchange bytes once. Each case copies
// them into its own roots and constructs its own catalog, journal and transcript.
function sourceFixture() {
  const root = mkdtempSync(join(process.env.SPIDER_GLOBAL_ROOT!,"local-case-"));
  onTestFinished(() => rmSync(root,{recursive:true,force:true}));
  const control = join(root,"control"); mkdirSync(control);
  const sessions = join(root,"sessions","project"); mkdirSync(sessions,{recursive:true});
  const header = join(sessions,"2026-01-01T00-00-00-000Z_parent.jsonl");
  const sources:SourceList[] = [], workFiles:string[] = [];
  for (const {machineId:machine} of seeds.filter(row => row.scope === "global")) {
    const sourceFile = (mode:string) => {
      const found = seeds.find(row => row.mode === mode && row.machineId === machine);
      if (!found || found.version !== 14) throw new Error("Missing archived fixture");
      return found.file;
    };
    const globalRoot = join(root,machine,"global"), project = join(root,machine,"project"), projectDir = join(project,".spider");
    mkdirSync(globalRoot,{recursive:true}); mkdirSync(projectDir,{recursive:true});
    const globalFile = join(globalRoot,"spider.db"), workFile = join(projectDir,"project.db"), repoFile = join(projectDir,"repo.db");
    copyFileSync(sourceFile("global"),globalFile); copyFileSync(sourceFile("first"),workFile);
    chmodSync(globalFile,0o600); chmodSync(workFile,0o600);
    const roam = join(globalRoot,"roam"); mkdirSync(roam,{recursive:true});
    writeFileSync(join(roam,"machine.json"),JSON.stringify({machineId:machine}),{mode:0o600});
    writeFileSync(join(roam,"config.json"),JSON.stringify({enabled:true,role:machine === HUB ? "hub" : "box",
      machineId:machine,hubMachineId:HUB,peers:[],coreUnit:"fixture"}),{mode:0o600});
    openJournal(join(roam,"journal.db"));
    const repo = repoSeeds.get(machine);
    if (!repo) throw new Error("Missing repository seed");
    copyFileSync(repo,repoFile); chmodSync(repoFile,0o600);
    const global = openDb(globalFile,{fileMustExist:true});
    try {
      global.prepare("INSERT INTO projects(project_key,real_path,git_common_dir,repo_key,db_path,created_at,last_seen_at) VALUES (?,?,NULL,NULL,?,1,1)")
        .run(project,project,workFile);
      writeLocal(global,"relocate-managed","parent",{sessionId:"parent",machineId:machine,historyMachine:HUB,
        repoKey:"fixture-repo",workspaceId:"fixture-workspace",repository:project,cwd:project,file:header,
        stores:["global","repo:fixture-repo",WORK_KEY]});
    } finally { global.close(); }
    if (machine === HUB) writeFileSync(header,`${JSON.stringify({type:"session",version:3,id:"parent",
      timestamp:"2026-01-01T00:00:00.000Z",cwd:project})}\n`);
    sources.push({version:1,machine,globalRoot,projects:[{path:workFile,project}],repos:[{path:repoFile,project}],
      transcriptRoots:machine === HUB ? [join(root,"sessions")] : [],additional:[]});
    workFiles.push(workFile);
  }
  return {root,control,sources,workFiles};
}

function fixture() {
  const f = sourceFixture(), root = f.sources[0].globalRoot, repoPath = f.sources[0].repos[0].path;
  for (const source of f.sources) chmodSync(join(source.globalRoot,"roam"), 0o700);
  const pkg = join(f.control,"package"), entries = join(pkg,"dist","roam");
  mkdirSync(entries,{recursive:true});
  writeFileSync(join(pkg,"package.json"),JSON.stringify({name:"@guru-irl/spider",version:"1.2.3"}));
  writeFileSync(join(entries,"cli.mjs"),"entry"); writeFileSync(join(entries,"cli-main.mjs"),"main");
  const original = nodeUrl.fileURLToPath;
  const spy = vi.spyOn(nodeUrl,"fileURLToPath").mockImplementation((value, options) =>
    String(value).endsWith("/packages/roam/src/ledger-upgrade.ts") ? join(entries,"cli-main.mjs") : original(value,options));
  syncBuiltinESMExports();
  onTestFinished(() => { spy.mockRestore(); syncBuiltinESMExports(); vi.unstubAllEnvs(); });
  const cohort = "joined";
  const contents = f.sources.map(source => collectOffline(source,{cohort,scratchRoot:f.control,format:2}));
  const parts = contents.map(content => ({content,sha256:digest(`${canonicalScopedJson(content)}\n`)}));
  const refs = parts.flatMap(part => part.content.files.map(file => ({part:part.sha256,file:file.path})));
  const holders = [WORK_KEY,"global","repo:fixture-repo"].map(key => ({key,
    parts:parts.filter(p => p.content.files.some(file => file.inventory?.storeKey === key)).map(p => p.sha256)}));
  const bundle = {version:1,cohort,parts,writers:refs,stores:refs,holders,resolutions:[]};
  const manifestPath = join(f.control,"bundle.json"), planPath = join(f.control,"plan.json");
  writeFileSync(manifestPath,canonicalScopedJson(bundle),{mode:0o600});
  vi.stubEnv("SPIDER_GLOBAL_ROOT",root);
  const cli = (...args:string[]) => {
    let out = "", err = "";
    const code = runLedgerUpgradeCli(args,{out:s => {out += s;},err:s => {err += s;}});
    return {code,out:out.trim(),err:err.trim()};
  };
  const planned = cli("plan","--manifest",manifestPath,"--limit","65536","--out",planPath);
  expect(planned.code,planned.err).toBe(0);
  const manifest = confirmedManifest(manifestPath,planPath), planBytes = readFileSync(planPath,"utf8");
  const ledger:LedgerPlan = {cohort,manifest:ref("bundle.json",readFileSync(manifestPath,"utf8")),plan:ref("plan.json",planBytes),
    confirm:planned.out,parts:[],release:manifest.evidence!.plan.releaseDigest,limit:65536,scopeSha256:digest(Buffer.from("scope")),backups:{}};
  expect(evidenceDigest(manifest.evidence!.plan)).toBe(planned.out);
  const allFiles = confirmedFiles(manifest,cohort,planned.out,[]);
  const files = allFiles.filter(file => file.machine === HUB);
  const ordered = orderLedger(manifest,planned.out), repoProofs = ordered.filter(unit => unit.machine === HUB && unit.pass === "repo").flatMap(unit => unit.proofs);
  const units:Unit[] = ["base","repo"].map(pass => ({id:pass,machine:HUB,pass:pass as "base"|"repo",
    files:files.filter(file => pass === "repo" ? file.inventory.scope === "repo" : file.inventory.scope !== "repo")
      .map(file => file.inventory.file.path),requires:pass === "repo" ? ["base"] : [],proofs:pass === "repo" ? repoProofs : [],exports:pass === "base" ? repoProofs : []}));
  const remoteUnits:Unit[] = [...new Set(allFiles.filter(file => file.machine !== HUB).map(file => file.machine))].flatMap((machine,index) =>
    (["base","repo"] as const).map(pass => ({id:`remote-${index}-${pass}`,machine,pass,
      files:allFiles.filter(file => file.machine === machine && (pass === "repo") === (file.inventory.scope === "repo"))
        .map(file => file.inventory.file.path),requires:[],proofs:[],exports:[]})).filter(unit => unit.files.length));
  const site:Site = {root,agentDir:root,machine:HUB,role:"hub",runDir:join(f.control,"runs")};
  const proofs = new Map<string,readonly HomeProof[]>();
  const ports:LocalPorts = {
    committedProof:async () => { throw Error("unexpected sibling proof"); },
    materialize:async (actualSite,actualPlan) => {
      expect(actualSite).toEqual(site); expect(actualPlan).toEqual(ledger);
      return {manifest:manifestPath,plan:planPath};
    },
    order:(actual,confirm) => { expect(actual.cohort).toBe(cohort); expect(confirm).toBe(planned.out); return [...units,...remoteUnits]; },
    proof:async (_site,pin,_unit,requires) => { const result = proofs.get(pin.artifact.sha256); if (!result) throw new Error("unverified proof");
      return {homes:result,completed:requires.map(unit => unit.id)}; },
    cold:async () => ({census:{homes:[],writers:ref("writers.json",""),unknown:0,turns:[],busy:[],strictness:"migration",valid:true},
      restarters:{ok:true,strictness:"migration"}}),
  };
  let sequence = 0;
  const cut = (proof?:LocalCut["proof"]):LocalCut => {
    const action = digest(`action-${sequence++}`), slot = "act";
    mkdirSync(join(site.runDir,runId,action,slot),{recursive:true,mode:0o700});
    return {site,plan:ledger,at:{run:runId,action,slot},...(proof ? {proof} : {})};
  };
  const read = (c:LocalCut,a:Artifact) => {
    const bytes = readFileSync(join(site.runDir,c.at.run,c.at.action,c.at.slot,a.name));
    expect(bytes.length).toBe(a.bytes); expect(digest(bytes)).toBe(a.sha256);
    return JSON.parse(bytes.toString("utf8"));
  };
  const version = (path:string) => readFileSync(path).readUInt32BE(60);
  const exportProof = () => {
    const path = join(f.control,"home-proof.json");
    const result = cli("inspect","--manifest",manifestPath,"--plan",planPath,"--committed-home",f.workFiles[0],"--out",path);
    expect(result.code,`${result.err}; home files: ${readdirSync(dirname(f.workFiles[0])).join(",")}`).toBe(0);
    const bytes = readFileSync(path,"utf8"), artifact = ref("home-proof.json",bytes);
    proofs.set(artifact.sha256,JSON.parse(bytes) as HomeProof[]);
    return {artifact,from:{run:runId,action:digest("home-proof"),slot:"act"}};
  };
  return {f,site,repoPath,manifestPath,planPath,planned,cli,ports,units,remoteUnits,cut,read,version,exportProof,root};
}

it("refuses a missing committedProof port before reading evidence", () => {
  const consume = vi.fn(() => { throw Error("consumed"); });
  const ports = {materialize:consume, order:consume, proof:consume, cold:consume} as unknown as LocalPorts;
  expect(() => createLocal(ports)).toThrow("committedProof-missing");
  expect(consume).not.toHaveBeenCalled();
});

it("uses real ordered units and refuses an unproved predecessor", async () => {
  const f = fixture();
  f.ports.order = () => {throw Error("untrusted order");};
  const local = createOrderedLocal(f.ports), check = f.cut();
  const receipt = await local.checkLocal(check);
  expect(f.read(check,receipt).files.every((file:{status:string}) => file.status === "untouched")).toBe(true);
  const order = orderLedger(confirmedManifest(f.manifestPath,f.planPath),f.planned.out);
  const dependent = order.find(unit => unit.machine === HUB && unit.requires.length > 0);
  expect(dependent).toBeDefined();
  if (!dependent) throw Error("Missing dependent unit");
  await expect(local.applyUnit(f.cut(),dependent)).rejects.toThrow("Missing prerequisite evidence");
  expect(f.version(f.repoPath)).toBe(14);
});

it("dispatches an authorized apply through real ordered local operations", async () => {
  const f = fixture(), location = f.cut(), plan = location.plan;
  const unit = orderLedger(confirmedManifest(f.manifestPath,f.planPath),f.planned.out).find(value => value.machine === HUB && !value.requires.length);
  expect(unit).toBeDefined(); if (!unit) throw Error("Missing initial unit");
  const from = {run:runId,action:location.at.action,slot:"act"}, planRef = {artifact:plan.plan,from};
  const inputs = {unit:unit.id,plan:planRef,key:null,proof:null,exports:[],completed:[]}, input = ref("inputs.json",canonicalJson(inputs));
  const q:Request = JSON.parse(canonicalJson({version:1,run:runId,target:HUB,action:location.at.action,parent:runId,ordinal:0,revision:0,intentAt:10,
    step:"convert",verb:"db:apply",role:"act",nonce:runId,specSha256:input.sha256,workerSha256:input.sha256,inputsSha256:input.sha256,input}));
  const cut:Cut = {id:"ledger-v15",mode:"apply",attempt:runId,approval:input.sha256,scope:input.sha256,release:plan.release,
    old:{[HUB]:input.sha256},helperManifestSha256:'a'.repeat(64),helper:helperPins([HUB],input.sha256),policy:input.sha256,window:{start:1,end:20},environment:"isolated"};
  const intent = {unit:unit.id,plan:plan.confirm,answer:planRef,firstApply:{artifact:input,from:{run:runId,action:location.at.action,slot:"inputs"}},child:{parent:runId,ordinal:0,target:HUB,
    inputsSha256:input.sha256,step:"convert" as const,verb:"db:apply" as const}};
  let authorized = false, coldCalls = 0;
  const ports:Omit<WritePorts,"checkLocal"|"applyUnit"|"observeUnit"> = {
    async bind(){return {cut,plan,unit,inputs,intent};},
    async cold(site,at){coldCalls++;return f.ports.cold(site,at);},
    async authorize(){if(!authorized) throw Error("unbound authorization");},
    async exportHome(){throw Error("unused");},async readHomes(){throw Error("unused");},async readCompleted(){throw Error("unused");},
    async writeProof(){throw Error("unused");},async checked(){throw Error("unused");},
  };
  const bound = bindLocalWritePorts(ports,{materialize:f.ports.materialize,proof:f.ports.proof,committedProof:f.ports.committedProof});
  const provider = createApplyProviders(bound)((_site,_q,parse)=>parse(inputs)).get("db:apply");
  if (!provider) throw Error("Missing apply provider");
  await expect(provider.act(f.site,q)).rejects.toThrow("unbound authorization");
  expect(f.version(unit.files[0])).toBe(14);
  authorized = true; coldCalls = 0;
  const receipt = await provider.act(f.site,q);
  expect(f.read(location,receipt).files[0].status).toBe("committed");
  expect(f.version(unit.files[0])).toBe(15);
  expect(coldCalls).toBeGreaterThanOrEqual(4);
});

it("home committed and repo still v14", async () => {
  const f = fixture(), local = createLocal(f.ports), baseCut = f.cut();
  const first = await local.applyUnit(baseCut,f.units[0]);
  expect(f.read(baseCut,first).files.some((file:{status:string}) => file.status === "committed")).toBe(true);
  expect([f.version(f.f.workFiles[0]),f.version(f.repoPath)]).toEqual([15,14]);
  const proof = f.exportProof(), repoCut = f.cut(proof);
  const repo = await local.applyUnit(repoCut,f.units[1]);
  expect(f.read(repoCut,repo).files).toEqual([{path:f.repoPath,status:"committed"}]);
  expect([f.version(f.f.workFiles[0]),f.version(f.repoPath)]).toEqual([15,15]);
  // A retry of the base pass must still authenticate the committed repo.
  const reopened=createLocal({...f.ports,committedProof:async (_cut:LocalCut,unit:Unit)=>{
    expect(unit.id).toBe("repo");return proof;
  }});
  const retry=f.cut();
  const checked=await reopened.checkLocal(retry,f.units[0]);
  expect(f.read(retry,checked).files.every((file:{status:string})=>file.status==="committed")).toBe(true);
  const home = openDbReadOnly(f.f.workFiles[0])!;
  try {
    expect(home.prepare("SELECT goal FROM ledger_work ORDER BY display_number").pluck().all()).toEqual(["B","Repo original"]);
    expect(home.prepare("SELECT id FROM ledger_work ORDER BY goal").pluck().all()).toEqual([
      `work:${JSON.stringify(["todo","parent","b".repeat(32)])}`,
      `work:${JSON.stringify(["todo","parent","c".repeat(32)])}`,
    ]);
  } finally {home.close();}
});

it("rejects a home proof that does not match the ordered dependency", async () => {
  const f = fixture(), local = createLocal(f.ports);
  await local.applyUnit(f.cut(),f.units[0]);
  const proof = f.exportProof();
  f.units[1] = {...f.units[1],proofs:["unbound"]};
  await expect(local.applyUnit(f.cut(proof),f.units[1])).rejects.toThrow();
  expect(f.version(f.repoPath)).toBe(14);
});

it("observes an untouched dependent without granting a write", async () => {
  const f = fixture(), local = createLocal(f.ports);
  await local.applyUnit(f.cut(),f.units[0]);
  const before = f.cut(), result = await local.observeUnit(before,f.units[1]);
  expect(f.read(before,result).files).toEqual([{path:f.repoPath,status:"untouched"}]);
  await expect(local.applyUnit(f.cut(),f.units[1])).rejects.toThrow();
  expect(f.version(f.repoPath)).toBe(14);
});

it("observes a committed dependent as unknown without its proof", async () => {
  const f = fixture(), local = createLocal(f.ports);
  await local.applyUnit(f.cut(),f.units[0]);
  const proof = f.exportProof();
  await local.applyUnit(f.cut(proof),f.units[1]);
  const unproved = f.cut(), result = await local.observeUnit(unproved,f.units[1]);
  expect(f.read(unproved,result).files).toEqual([{path:f.repoPath,status:"unknown"}]);
});

it("refuses changed units, plan pins and stale exclusion before writing", async () => {
  const f = fixture(), local = createLocal(f.ports), check = f.cut();
  const receipt = await local.checkLocal(check);
  expect(f.read(check,receipt).files.every((file:{status:string}) => file.status === "untouched")).toBe(true);
  await expect(local.applyUnit(f.cut(),{...f.units[0],files:f.units[0].files.slice(0,1)})).rejects.toThrow();
  await expect(createLocal({...f.ports,order:() => f.units}).checkLocal(f.cut())).rejects.toThrow();
  const mismatch = {...f.cut(),plan:{...f.cut().plan,confirm:"0".repeat(64)}};
  const mismatchedPorts = {...f.ports,materialize:async () => ({manifest:f.manifestPath,plan:f.planPath})};
  await expect(createLocal(mismatchedPorts).checkLocal(mismatch)).rejects.toThrow();
  let reads = 0;
  const fading = createLocal({...f.ports,cold:async (...args) => {
    const cold = await f.ports.cold(...args);
    if (++reads === 2) return {...cold,restarters:{ok:false as const,reason:"observe",strictness:"migration" as const}};
    return cold;
  }});
  await expect(fading.applyUnit(f.cut(),f.units[0])).rejects.toThrow();
  expect([f.version(f.f.workFiles[0]),f.version(f.repoPath)]).toEqual([14,14]);
});

it("changed committed repo readback is unknown and blocks resume", async () => {
  const f = fixture(), local = createLocal(f.ports);
  await local.applyUnit(f.cut(),f.units[0]);
  const proof = f.exportProof();
  await local.applyUnit(f.cut(proof),f.units[1]);
  const db = openDb(f.repoPath,{fileMustExist:true});
  try {
    expect(db.prepare("UPDATE roam_ledger_upgrade SET proof=? WHERE k=?")
      .run('{"changed":true}','["home-readback"]').changes).toBe(1);
  } finally { db.close(); }
  const observation = f.cut(proof), result = await local.observeUnit(observation,f.units[1]);
  expect(f.read(observation,result).files).toEqual(expect.arrayContaining([
    expect.objectContaining({path:f.repoPath,status:"unknown"}),
  ]));
  await expect(local.applyUnit(f.cut(proof),f.units[1])).rejects.toThrow();
});

it("rejects missing and false prerequisite evidence", async () => {
  const f = fixture(), local = createLocal(f.ports);
  await local.applyUnit(f.cut(),f.units[0]);
  const pin = f.exportProof(), original = f.ports.proof;
  await expect(local.applyUnit(f.cut(),f.units[1])).rejects.toThrow();
  const withProof = (transform:(value:Awaited<ReturnType<LocalPorts["proof"]>>) => Awaited<ReturnType<LocalPorts["proof"]>>) =>
    createLocal({...f.ports,proof:async (...args) => transform(await original(...args))});
  const changed = withProof(value => ({...value,homes:value.homes.map(home => ({...home,readback:"0".repeat(64) as HomeProof["readback"]}))}));
  const foreign = withProof(value => ({...value,homes:[...value.homes,
    {...value.homes[0],readback:"f".repeat(64) as HomeProof["readback"]}]}));
  for (const candidate of [changed,foreign]) {
    await expect(candidate.applyUnit(f.cut(pin),f.units[1])).rejects.toThrow();
    expect(f.version(f.repoPath)).toBe(14);
  }
});

it("rejects duplicate and incomplete prerequisite evidence", async () => {
  const f = fixture(), local = createLocal(f.ports);
  await local.applyUnit(f.cut(),f.units[0]);
  const pin = f.exportProof(), original = f.ports.proof;
  const withProof = (transform:(value:Awaited<ReturnType<LocalPorts["proof"]>>) => Awaited<ReturnType<LocalPorts["proof"]>>) =>
    createLocal({...f.ports,proof:async (...args) => transform(await original(...args))});
  const duplicate = withProof(value => ({...value,homes:[...value.homes,...value.homes]}));
  const incomplete = withProof(value => ({...value,completed:[]}));
  const extra = withProof(value => ({...value,completed:[...value.completed,"foreign"]}));
  for (const candidate of [duplicate,incomplete,extra]) {
    await expect(candidate.applyUnit(f.cut(pin),f.units[1])).rejects.toThrow();
    expect(f.version(f.repoPath)).toBe(14);
  }
});

it("observes a lost outcome before the next local commit", async () => {
  const f = fixture(), base = f.units[0], work = f.f.workFiles[0];
  const units:Unit[] = [
    {...base,id:"home",files:[work]},
    {...base,id:"other",files:base.files.filter(path => path !== work),exports:[]},
    {...f.units[1],requires:["home","other"]},
  ];
  const local = createLocal({...f.ports,order:() => [...units,...f.remoteUnits]});
  const first = f.cut(), lost = {...first,at:{...first.at,action:digest("lost-action")}};
  await expect(local.applyUnit(lost,units[0])).rejects.toThrow();
  expect([f.version(work),f.version(f.repoPath)]).toEqual([15,14]);
  const observed = f.cut(), result = await local.observeUnit(observed,units[0]);
  expect(f.read(observed,result).files).toEqual([{path:work,status:"committed"}]);
  await local.applyUnit(f.cut(),units[0]);
  const pin = f.exportProof();
  await expect(local.applyUnit(f.cut(pin),units[2])).rejects.toThrow();
  expect([f.version(work),f.version(f.repoPath)]).toEqual([15,14]);
});

it("changed completed backup refuses resume", async () => {
  const f = fixture(), local = createLocal(f.ports);
  await local.applyUnit(f.cut(),f.units[0]);
  const proof = f.exportProof();
  const backupDir = join(f.root,"roam","backups"), backups = readdirSync(backupDir);
  const homeHash = digest(f.f.workFiles[0]);
  const name = backups.find(item => item.includes(homeHash));
  expect(name).toBeTruthy();
  const backup = join(backupDir,name!);
  const data = readFileSync(backup); data[data.length-1] ^= 1; writeFileSync(backup,data);
  const observation = f.cut(), result = await local.observeUnit(observation,f.units[0]);
  expect(f.read(observation,result).files).toEqual(expect.arrayContaining([
    expect.objectContaining({path:f.f.workFiles[0],status:"unknown"}),
  ]));
  await expect(local.applyUnit(f.cut(proof),f.units[1])).rejects.toThrow();
  expect([f.version(f.f.workFiles[0]),f.version(f.repoPath)]).toEqual([15,14]);
});
