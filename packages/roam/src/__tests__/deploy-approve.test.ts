import { resolveDecisionProject } from "../../../host/src/decisions/project";
import { piSessionId } from "./deploy-session-fixture";
import {helperPins} from './deploy-helper-fixture';
import Database from "better-sqlite3";
import { existsSync, linkSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { gzipSync } from "node:zlib";
import { createHash } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test, vi } from "vitest";
import { openDbReadOnly, paths, setGlobalDbPathForTests } from "@spider/db-core";
import { decisionApprovalText, isAgentCommand, readDeployDecision, saveDeployApproval, saveCutInput, useDeployApproval, withMigrationApproval, readReleaseCandidate, cacheDeployInputs, approveRelease, type DecisionScope, type MigrationApproval, type ReleaseCandidate } from "../deploy-approve";
import { describeCutScope, type Scope } from "../deploy-cut-approval";
import type { EnrolledScope } from "../deploy-cli";
import { readApproval } from "../deploy-release";
import { inspectArchive, manifestInventorySha256 } from "../../../../scripts/release/deploy-manifest.mjs";
import { RELEASE_ENTRIES } from "../release-request";
import { fixtureBuild } from "./deploy-fakes";
import { canonicalJson } from "../deploy-wire";
import { closeRun, openRun, workerPins, type FleetSpec } from "../fleet-record";
import type { MigrationSpec } from "../fleet-migration";

function archive(files:Record<string,string>):Buffer {
  const chunks:Buffer[] = [];
  for (const [name,text] of Object.entries(files)) {
    const body=Buffer.from(text), header=Buffer.alloc(512);
    header.write(`package/${name}`,0,100,"utf8");
    const octal=(offset:number,length:number,value:number)=>header.write(value.toString(8).padStart(length-1,"0")+"\0",offset,length,"ascii");
    octal(100,8,0o644);octal(108,8,0);octal(116,8,0);octal(124,12,body.length);octal(136,12,0);
    header.fill(32,148,156);header.write("0",156);header.write("ustar\0",257);header.write("00",263);
    octal(148,8,header.reduce((sum,byte)=>sum+byte,0));
    chunks.push(header,body,Buffer.alloc((512-body.length%512)%512));
  }
  return gzipSync(Buffer.concat([...chunks,Buffer.alloc(1024)]));
}
const session = piSessionId();
const hub = "00000000-0000-4000-8000-000000000001";
const migration:MigrationApproval = {scopeSha256:"1".repeat(64),contextSha256:"2".repeat(64),environment:"isolated",window:{start:0,end:Number.MAX_SAFE_INTEGER},mode:"trial"};
const scope:DecisionScope = { archivePrefix:"0123456789ab", releaseSha256:"a".repeat(64), operation:"trial",migration,
  cohort:["alpha","beta","delta","epsilon","eta","gamma","theta","zeta"] };

test("retains a scope with stale-binding counts for explicit approval", ({onTestFinished}) => {
  const root=mkdtempSync(join(tmpdir(),"deploy-cut-input-"));
  onTestFinished(()=>rmSync(root,{recursive:true,force:true}));
  const machines=Array.from({length:8},(_,n)=>({id:`00000000-0000-4000-8000-${String(n+1).padStart(12,"0")}`,core:`core-${n}`,build:"a".repeat(64)}));
  const input:Scope={machines,controller:session,router:session,command:"c".repeat(64),successor:null,helperManifestSha256:'a'.repeat(64),helper:helperPins(machines.map(m=>m.id),"d".repeat(64)),policy:"e".repeat(64),release:"f".repeat(64),environment:"isolated",
    limits:Object.fromEntries(machines.map(m=>[m.id,{partBytes:1234,planBytes:5678}])),
    retire:{[hub]:{expectSha256:"a".repeat(64),protectSha256:"b".repeat(64),counts:{absent:1,stub:0,legacy:0,staleBinding:2,orphanBinding:0}}}};
  const described=describeCutScope(input,migration.window), file=join(root,"scope.json");
  writeFileSync(file,canonicalJson(input),{mode:0o600});
  const approval={...migration,scopeSha256:described.scopeSha256,contextSha256:described.contextSha256};
  expect(()=>saveCutInput(root,file,approval)).not.toThrow();
  expect(readFileSync(join(root,"roam/deploy/cut-inputs",`${described.scopeSha256}.json`),"utf8")).toBe(canonicalJson(input));
});

test("agent ancestry is not an interactive approval source", () => {
  expect(isAgentCommand("/usr/bin/node /opt/tools/spider-exec --query example")).toBe(true);
  expect(isAgentCommand("/usr/bin/node /opt/pi-coding-agent/dist/cli.js")).toBe(true);
  expect(isAgentCommand("pi")).toBe(true);
  expect(isAgentCommand("/bin/zsh -l")).toBe(false);
});

test("only the selected answered option authorizes the exact release and cohort", ({onTestFinished}) => {
  const root = mkdtempSync(join(tmpdir(),"deploy-decision-"));
  onTestFinished(() => rmSync(root,{recursive:true,force:true}));
  const file = join(root,"decision.db"), writer = new Database(file);
  onTestFinished(() => { if (writer.open) writer.close(); });
  writer.exec("CREATE TABLE decisions (session_id TEXT, number INTEGER, state TEXT, revision INTEGER, answer_seq INTEGER, answered_at INTEGER, options_json TEXT, answer_json TEXT)");
  const effect = `Approve trial release ${"a".repeat(64)} archive 0123456789ab cohort alpha,beta,delta,epsilon,eta,gamma,theta,zeta ledger-v15 mode trial scope ${migration.scopeSha256} context ${migration.contextSha256} environment isolated window 0-${Number.MAX_SAFE_INTEGER}.`;
  expect(decisionApprovalText(scope)).toBe(effect);
  const counts={absent:1,stub:2,legacy:3,staleBinding:0,orphanBinding:0};
  const retirement=decisionApprovalText({...scope,retire:{[hub]:counts}});
  expect(retirement).toContain(`${hub}: absent 1, stub 2, legacy 3, stale binding 0, orphan binding 0`);
  expect(retirement).toContain("The trial does not undo retirement.");
  const disposable=decisionApprovalText({...scope,retire:{[hub]:{...counts,disposablePrefixes:["/trees","/work"],
    disposable:3,tables:{projects:2,run_routes:1},content:{stores:2,openTodos:1,todos:4,decisions:5,runs:6,sessions:7}}}});
  for(const detail of ['"/trees"','"/work"','disposable 3','projects 2','run_routes 1','stores 2','open todos 1','all todos 4','decisions 5','runs 6','sessions 7'])
    expect(disposable).toContain(detail);
  expect(()=>decisionApprovalText({...scope,cohort:scope.cohort.slice(1)})).toThrow();
  const options = [{label:"Approve",effect},{label:"Decline",effect:"Do not start this deployment."}];
  writer.prepare("INSERT INTO decisions VALUES (?,?,?,?,?,?,?,?)").run(session,173,"answered",2,4,123,JSON.stringify(options),JSON.stringify({kind:"options",labels:["Approve"]}));
  const db = openDbReadOnly(file)!;
  onTestFinished(() => db.close());
  const before = writer.prepare("SELECT * FROM decisions").get();
  expect(readDeployDecision(db,session,"D173",scope)).toEqual({session,number:173,revision:2,answerSeq:4});
  expect(() => readDeployDecision(db,session,"D173",{...scope,retire:{[hub]:counts}})).toThrow();
  expect(() => readDeployDecision(db,session,"D173",{...scope,operation:"migration"})).toThrow();
  expect(() => readDeployDecision(db,session,"D173",{...scope,archivePrefix:"0123456789ac"})).toThrow();
  expect(() => readDeployDecision(db,session,"D173",{...scope,cohort:scope.cohort.slice(1)})).toThrow();
  expect(() => readDeployDecision(db,session,"D173",{...scope,releaseSha256:"b".repeat(64)})).toThrow();
  for (const changed of [{...migration,scopeSha256:"3".repeat(64)},{...migration,contextSha256:"4".repeat(64)},
    {...migration,environment:"live" as const},{...migration,window:{start:1,end:Number.MAX_SAFE_INTEGER}}])
    expect(()=>readDeployDecision(db,session,"D173",{...scope,migration:changed})).toThrow();
  expect(()=>readDeployDecision(db,session,"D173",{...scope,operation:"migration",migration:{...migration,mode:"apply"}})).toThrow();
  expect(writer.prepare("SELECT * FROM decisions").get()).toEqual(before);
  writer.prepare("UPDATE decisions SET state='open'").run();
  expect(() => readDeployDecision(db,session,"D173",scope)).toThrow();
  writer.prepare("UPDATE decisions SET state='answered', answer_json=?").run(JSON.stringify({kind:"options",labels:["Decline"]}));
  expect(() => readDeployDecision(db,session,"D173",scope)).toThrow();
});

test("a saved approval has a fresh attempt and consumes the decision once", async ({onTestFinished}) => {
  const root = mkdtempSync(join(tmpdir(),"deploy-approval-"));
  onTestFinished(() => rmSync(root,{recursive:true,force:true}));
  const decision = {project:"project-fixture",session,number:173,revision:2,answerSeq:4};
  const input = {archiveSha256:"c".repeat(64),releaseSha256:scope.releaseSha256,manifestSha256:"d".repeat(64),
    platformsSha256:"e".repeat(64),hub,peers:Array.from({length:7},(_,i) => ({uuid:`00000000-0000-4000-8000-${String(i+2).padStart(12,"0")}`,core:`core-${i+2}`})),
    controller:session,cohort:scope.cohort,operation:"trial" as const,migration,decision};
  await expect(saveDeployApproval(root,{...input,hub:session})).rejects.toThrow("approval-invalid");
  await expect(saveDeployApproval(root,input,()=>session)).rejects.toThrow("approval-attempt-invalid");
  const approval = await saveDeployApproval(root,input,()=>"00000000-0000-4000-8000-000000000003");
  expect(approval).toEqual({version:1,attempt:"00000000-0000-4000-8000-000000000003",archiveSha256:input.archiveSha256,
    manifestSha256:input.manifestSha256,platformsSha256:input.platformsSha256,hub,peers:input.peers,controller:session});
  expect(await readApproval(root,input.archiveSha256)).toEqual(approval);
  await expect(saveDeployApproval(root,{...input,archiveSha256:"f".repeat(64)},()=>"00000000-0000-4000-8000-000000000004")).rejects.toThrow();
  await expect(saveDeployApproval(root,{...input,archiveSha256:"f".repeat(64),decision:{...decision,number:174}},()=>"00000000-0000-4000-8000-000000000003")).rejects.toThrow();
});

test("a trial attempt cannot authorize conversion or be consumed twice", async ({onTestFinished}) => {
  const root = mkdtempSync(join(tmpdir(),"deploy-attempt-"));
  onTestFinished(() => rmSync(root,{recursive:true,force:true}));
  const input = {archiveSha256:"c".repeat(64),releaseSha256:scope.releaseSha256,manifestSha256:"d".repeat(64),
    platformsSha256:"e".repeat(64),hub,peers:Array.from({length:7},(_,i) => ({uuid:`00000000-0000-4000-8000-${String(i+2).padStart(12,"0")}`,core:`core-${i+2}`})),
    controller:session,cohort:scope.cohort,operation:"trial" as const,migration};
  const approval = await saveDeployApproval(root,input,()=>"00000000-0000-4000-8000-000000000003");
  const release = {archiveSha256:input.archiveSha256,releaseSha256:input.releaseSha256,build:"fixture",pi:"fixture",lockSha256:"a".repeat(64),readyAt:1,schema:14};
  let starts = 0; const launch = async () => ++starts;
  await expect(useDeployApproval(root,approval,release,"migration",input.cohort,launch)).rejects.toThrow();
  expect(starts).toBe(0);
  expect(await useDeployApproval(root,approval,release,"trial",input.cohort,launch,migration)).toBe(1);
  await expect(useDeployApproval(root,approval,release,"trial",input.cohort,launch,migration)).rejects.toThrow();
  expect(starts).toBe(1);
});

test('refuses a short remaining migration window without consuming the approval', async ({onTestFinished}) => {
  const root=mkdtempSync(join(tmpdir(),'deploy-window-'));onTestFinished(()=>rmSync(root,{recursive:true,force:true}));
  const now=Date.now(), windowed={...migration,window:{start:now-1000,end:now+5000}};
  const peers=Array.from({length:7},(_,i)=>({uuid:`00000000-0000-4000-8000-${String(i+10).padStart(12,'0')}`,core:`core-${i}`}));
  const input={archiveSha256:'c'.repeat(64),releaseSha256:scope.releaseSha256,manifestSha256:'d'.repeat(64),platformsSha256:'e'.repeat(64),hub:session,peers,controller:session,cohort:scope.cohort,operation:'trial' as const,migration:windowed};
  const approval=await saveDeployApproval(root,input,()=>"00000000-0000-4000-8000-000000000003");
  const clock=vi.spyOn(Date,'now').mockReturnValue(now);onTestFinished(()=>clock.mockRestore());
  const release={archiveSha256:input.archiveSha256,releaseSha256:input.releaseSha256,build:'fixture',pi:'fixture',lockSha256:'a'.repeat(64),readyAt:1,schema:14};
  let starts=0;const launch=async()=>++starts;
  await expect(useDeployApproval(root,approval,release,'trial',scope.cohort,launch,windowed)).rejects.toThrow('approval-window');
  expect(starts).toBe(0);
  expect(await withMigrationApproval(root,approval,async binding=>binding.used)).toBe(false);
});

test("migration approval binds static scope, context, environment, window and mode", async ({onTestFinished}) => {
  const root=mkdtempSync(join(tmpdir(),"deploy-migration-binding-"));onTestFinished(()=>rmSync(root,{recursive:true,force:true}));
  const migration={scopeSha256:"1".repeat(64),contextSha256:"2".repeat(64),environment:"isolated" as const,window:{start:0,end:Number.MAX_SAFE_INTEGER},mode:"trial" as const};
  const peers=Array.from({length:7},(_,i)=>({uuid:`00000000-0000-4000-8000-${String(i+10).padStart(12,"0")}`,core:`core-${i}`}));
  const input={archiveSha256:"c".repeat(64),releaseSha256:scope.releaseSha256,manifestSha256:"d".repeat(64),platformsSha256:"e".repeat(64),hub,peers,controller:session,cohort:scope.cohort,operation:"trial" as const,migration};
  const text=decisionApprovalText({...scope,migration});
  for(const value of ["trial",migration.scopeSha256,migration.contextSha256,migration.environment,String(migration.window.start),String(migration.window.end)])expect(text).toContain(value);
  await expect(saveDeployApproval(root,{...input,migration:undefined},()=>"00000000-0000-4000-8000-000000000003")).rejects.toThrow();
  const approval=await saveDeployApproval(root,input,()=>"00000000-0000-4000-8000-000000000003");
  const release={archiveSha256:input.archiveSha256,releaseSha256:input.releaseSha256,build:"fixture",pi:"fixture",lockSha256:"a".repeat(64),readyAt:1,schema:14};
  expect(await withMigrationApproval(root,approval,async binding=>binding)).toEqual({approval,release:input.releaseSha256,operation:"trial",
    scope:migration.scopeSha256,context:migration.contextSha256,environment:migration.environment,window:migration.window,mode:"trial",used:false});
  let starts=0;const launch=async()=>++starts;
  for (const changed of [{...migration,scopeSha256:"3".repeat(64)},{...migration,contextSha256:"4".repeat(64)},
    {...migration,environment:"live" as const},{...migration,window:{...migration.window,end:migration.window.end-1}},
    {...migration,mode:"apply" as const}])
    await expect(useDeployApproval(root,approval,release,"trial",scope.cohort,launch,changed)).rejects.toThrow();
  expect(starts).toBe(0);
  expect(await useDeployApproval(root,approval,release,"trial",scope.cohort,launch,migration)).toBe(1);
  expect(await withMigrationApproval(root,approval,async binding=>binding.used)).toBe(true);
});

test("apply needs its own live migration approval and decision wording", async ({onTestFinished}) => {
  const root=mkdtempSync(join(tmpdir(),"deploy-apply-binding-"));onTestFinished(()=>rmSync(root,{recursive:true,force:true}));
  const apply={...migration,environment:"live" as const,mode:"apply" as const};
  const peers=Array.from({length:7},(_,i)=>({uuid:`00000000-0000-4000-8000-${String(i+10).padStart(12,"0")}`,core:`core-${i}`}));
  const input={archiveSha256:"c".repeat(64),releaseSha256:scope.releaseSha256,manifestSha256:"d".repeat(64),platformsSha256:"e".repeat(64),hub,peers,controller:session,cohort:scope.cohort,operation:"migration" as const,migration:apply};
  expect(decisionApprovalText({...scope,operation:"migration",migration:apply})).toContain("mode apply");
  await expect(saveDeployApproval(root,input)).rejects.toThrow("new-trial-required");
});

test("approval inspection binds the archive, sidecars and original readiness", async ({onTestFinished}) => {
  const root = mkdtempSync(join(tmpdir(),"deploy-candidate-"));
  onTestFinished(() => rmSync(root,{recursive:true,force:true}));
  const tgz = join(root,"release.tgz");
  const files:Record<string,string> = {"package.json":JSON.stringify({name:"@guru-irl/spider",version:"1.2.3"}),
    "npm-shrinkwrap.json":JSON.stringify({name:"@guru-irl/spider",version:"1.2.3",lockfileVersion:3,packages:{}}),
    "dist/extension.js":`// ${fixtureBuild[0]}\n// ${fixtureBuild[1]}\n`,
    "dist/extension.js.ready":`${fixtureBuild[0]}\n`,"dist/roam/cli-main.mjs":'const pin = "spider-box-pi-pin:1.6.0";\n'};
  for (const entry of RELEASE_ENTRIES) files[entry] ??= `fixture ${entry}\n`;
  writeFileSync(tgz,archive(files),{mode:0o600});
  const parsed=inspectArchive(readFileSync(tgz));
  const hash=(bytes:Buffer)=>createHash("sha256").update(bytes).digest("hex");
  const entries=[...parsed.files.entries()].sort(([a],[b])=>a < b ? -1 : a > b ? 1 : 0)
    .map(([path,data])=>({path,size:data.length,sha256:hash(data),exec:false}));
  const manifest=Buffer.from(JSON.stringify({version:1,archiveSha256:parsed.archiveSha256,releaseSha256:parsed.releaseSha256,
    build:parsed.build,pi:parsed.pi,lockSha256:parsed.lockSha256,readyAt:123,schema:14,entries}));
  writeFileSync(`${tgz}.deploy.json`,manifest,{mode:0o600});
  const pack=Buffer.from("verified dependency bytes"), packPath=`${tgz}.darwin-arm64-127.deps`;
  writeFileSync(packPath,pack,{mode:0o600});
  const index={version:1 as const,archiveSha256:parsed.archiveSha256,manifestSha256:hash(manifest),lockSha256:parsed.lockSha256,
    platforms:[{os:"darwin" as const,arch:"arm64" as const,abi:"127",node:"22.19.0",nodeSha256:"a".repeat(64),archiveSha256:parsed.archiveSha256,
      lockSha256:parsed.lockSha256,bytes:pack.length,sha256:hash(pack),inventorySha256:"b".repeat(64),native:[],inventory:[]}],compatibility:[]};
  writeFileSync(`${tgz}.deploy.platforms.json`,JSON.stringify(index),{mode:0o600});
  const releases=join(root,"roam/deploy/releases");mkdirSync(releases,{recursive:true,mode:0o700});
  const readiness=join(releases,`${parsed.archiveSha256}.json`);
  writeFileSync(readiness,JSON.stringify({version:1,archiveSha256:parsed.archiveSha256,readyAt:123,entriesSha256:manifestInventorySha256(entries)}),{mode:0o600});
  const candidate=await readReleaseCandidate(tgz,root,async()=>index);
  expect(candidate.release).toMatchObject({archiveSha256:parsed.archiveSha256,build:fixtureBuild.join("\n"),readyAt:123});
  writeFileSync(readiness,JSON.stringify({version:1,archiveSha256:parsed.archiveSha256,readyAt:123,entriesSha256:"0".repeat(64)}));
  await expect(readReleaseCandidate(tgz,root,async()=>index)).rejects.toThrow();
  writeFileSync(readiness,JSON.stringify({version:1,archiveSha256:parsed.archiveSha256,readyAt:123,entriesSha256:manifestInventorySha256(entries)}));
  const approval={version:1 as const,attempt:hub,archiveSha256:parsed.archiveSha256,manifestSha256:candidate.manifestSha256,
    platformsSha256:candidate.platformsSha256,hub,peers:[],controller:session};
  const cached=await cacheDeployInputs(tgz,root,approval,async()=>index);
  expect(readFileSync(`${cached}.darwin-arm64-127.deps`)).toEqual(pack);
  expect(readFileSync(`${cached}.deploy.json`)).toEqual(manifest);
  writeFileSync(packPath,Buffer.from("changed"));
  await expect(cacheDeployInputs(tgz,root,approval,async()=>index)).rejects.toThrow();
  writeFileSync(tgz,Buffer.from("changed"));
  await expect(readReleaseCandidate(tgz,root,async()=>index)).rejects.toThrow();
});

test("the approval command reads the v7 controller decision and binds it to one trial attempt", async ({onTestFinished}) => {
  const root=mkdtempSync(join(tmpdir(),"deploy-authorize-"));
  onTestFinished(()=>rmSync(root,{recursive:true,force:true}));
  const cwd=process.cwd();
  onTestFinished(()=>{process.chdir(cwd);vi.unstubAllEnvs();});
  vi.stubEnv("PI_SPIDER_TOP_SESSION_ID",session);
  vi.stubEnv("GIT_CEILING_DIRECTORIES",tmpdir());
  process.chdir(root);
  const project=resolveDecisionProject(root,session,"read-only");
  expect(project.worktreeRoot).toBe(process.cwd());
  mkdirSync(project.stateRoot,{recursive:true});
  const writer=new Database(project.dbPath);
  onTestFinished(()=>{if(writer.open)writer.close();});
  writer.exec("CREATE TABLE decisions (session_id TEXT, number INTEGER, state TEXT, revision INTEGER, answer_seq INTEGER, answered_at INTEGER, options_json TEXT, answer_json TEXT)");
  writer.prepare("INSERT INTO decisions VALUES (?,?,?,?,?,?,?,?)").run(session,173,"answered",1,1,1,JSON.stringify([{label:"Approve",effect:decisionApprovalText(scope)},{label:"Decline",effect:"No deployment should start."}]),JSON.stringify({kind:"options",labels:["Approve"]}));
  const archiveSha256=scope.archivePrefix+"c".repeat(52), release={archiveSha256,releaseSha256:scope.releaseSha256,
    build:fixtureBuild.join("\n"),pi:"1.6.0",lockSha256:"a".repeat(64),readyAt:123,schema:14};
  const peers=Array.from({length:7},(_,i)=>({uuid:`00000000-0000-4000-8000-${String(i+10).padStart(12,"0")}`,core:`core-${i}`}));
  const candidate={release,manifestSha256:"d".repeat(64),platformsSha256:"e".repeat(64)};
  const ports={candidate:async()=>candidate,enrollment:async()=>({hub,peers,cohort:scope.cohort})};
  const io={out:(_s:string)=>{},err:(_s:string)=>{}};
  const approval=await approveRelease(join(root,"release.tgz"),root,io,{decision:"D173",ports,migration});
  expect(approval.archiveSha256).toBe(archiveSha256);
  expect(approval.controller).toBe(session);
  expect(await readApproval(root,archiveSha256)).toEqual(approval);
  let starts=0;
  await expect(useDeployApproval(root,approval,release,"migration",scope.cohort,async()=>++starts)).rejects.toThrow();
  expect(starts).toBe(0);
  expect(await useDeployApproval(root,approval,release,"trial",scope.cohort,async()=>++starts,migration)).toBe(1);
});

test("deploy decision lookup leaves an absent project and catalog untouched", async ({onTestFinished}) => {
  const root=mkdtempSync(join(tmpdir(),"deploy-empty-decision-")), project=join(root,"project"), global=join(root,"global");
  mkdirSync(project);
  const oldRoot=paths.globalRoot, cwd=vi.spyOn(process,"cwd").mockReturnValue(project);
  paths.globalRoot=global; setGlobalDbPathForTests(join(global,"spider.db"));
  vi.stubEnv("PI_SPIDER_TOP_SESSION_ID",session); vi.stubEnv("GIT_CEILING_DIRECTORIES",root);
  onTestFinished(()=>{cwd.mockRestore(); paths.globalRoot=oldRoot; setGlobalDbPathForTests(null); vi.unstubAllEnvs(); rmSync(root,{recursive:true,force:true});});
  const release={archiveSha256:"c".repeat(64),releaseSha256:scope.releaseSha256,build:fixtureBuild.join("\n"),pi:"1.6.0",lockSha256:"a".repeat(64),readyAt:123,schema:14};
  const ports={candidate:async()=>({release,manifestSha256:"d".repeat(64),platformsSha256:"e".repeat(64)}),enrollment:async()=>({hub:session,peers:[],cohort:scope.cohort})};
  await expect(approveRelease(join(root,"release.tgz"),root,{out:()=>{},err:()=>{}},{decision:"D173",ports})).rejects.toThrow("decision-unavailable");
  expect(existsSync(join(project,".spider"))).toBe(false);
  expect(existsSync(global)).toBe(false);
});

test("TTY approval rejects noninteractive and agent environments", async ({onTestFinished}) => {
  const root=mkdtempSync(join(tmpdir(),"deploy-no-tty-"));
  const inputDescriptor=Object.getOwnPropertyDescriptor(process.stdin,"isTTY"),outputDescriptor=Object.getOwnPropertyDescriptor(process.stdout,"isTTY");
  onTestFinished(()=>{
    if(inputDescriptor)Object.defineProperty(process.stdin,"isTTY",inputDescriptor);else Reflect.deleteProperty(process.stdin,"isTTY");
    if(outputDescriptor)Object.defineProperty(process.stdout,"isTTY",outputDescriptor);else Reflect.deleteProperty(process.stdout,"isTTY");
    vi.unstubAllEnvs();rmSync(root,{recursive:true,force:true});
  });
  const release={archiveSha256:"c".repeat(64),releaseSha256:scope.releaseSha256,build:fixtureBuild.join("\n"),pi:"1.6.0",lockSha256:"a".repeat(64),readyAt:123,schema:14};
  const peers=Array.from({length:7},(_,i)=>({uuid:`00000000-0000-4000-8000-${String(i+10).padStart(12,"0")}`,core:`core-${i}`}));
  const ports={candidate:async()=>({release,manifestSha256:"d".repeat(64),platformsSha256:"e".repeat(64)}),enrollment:async()=>({hub,peers,cohort:scope.cohort})};
  const attempt=()=>approveRelease(join(root,"release.tgz"),root,{out:()=>{},err:()=>{}},{ports});
  Object.defineProperty(process.stdin,"isTTY",{configurable:true,value:false});Object.defineProperty(process.stdout,"isTTY",{configurable:true,value:false});
  await expect(attempt()).rejects.toThrow("terminal-required");
  Object.defineProperty(process.stdin,"isTTY",{configurable:true,value:true});Object.defineProperty(process.stdout,"isTTY",{configurable:true,value:true});
  vi.stubEnv("PI_TEST_CONTEXT","1");
  await expect(attempt()).rejects.toThrow("terminal-required");
  expect(()=>readFileSync(join(root,"roam/deploy/approvals",`${release.archiveSha256}.json`))).toThrow();
});

test("a mismatched decision explains the exact approval text", async ({onTestFinished}) => {
  const root=mkdtempSync(join(tmpdir(),"deploy-decision-text-"));
  onTestFinished(()=>rmSync(root,{recursive:true,force:true}));
  const archiveSha256=scope.archivePrefix+"c".repeat(52),release={archiveSha256,releaseSha256:scope.releaseSha256,build:fixtureBuild.join("\n"),pi:"1.6.0",lockSha256:"a".repeat(64),readyAt:123,schema:14};
  const peers=Array.from({length:7},(_,i)=>({uuid:`00000000-0000-4000-8000-${String(i+10).padStart(12,"0")}`,core:`core-${i}`}));
  const err:string[]=[],ports={candidate:async()=>({release,manifestSha256:"d".repeat(64),platformsSha256:"e".repeat(64)}),
    enrollment:async()=>({hub,peers,cohort:scope.cohort}),decision:async()=>{throw Error("decision-scope-mismatch");}};
  await expect(approveRelease(join(root,"release.tgz"),root,{out:()=>{},err:s=>err.push(s)},{decision:"D173",ports,migration})).rejects.toThrow();
  expect(err.join("")).toContain(decisionApprovalText(scope));
});

test("interactive scope includes the archive and both sidecar digests", async ({onTestFinished}) => {
  const root=mkdtempSync(join(tmpdir(),"deploy-prompt-"));
  onTestFinished(()=>rmSync(root,{recursive:true,force:true}));
  const release={archiveSha256:"c".repeat(64),releaseSha256:scope.releaseSha256,build:fixtureBuild.join("\n"),pi:"1.6.0",lockSha256:"a".repeat(64),readyAt:123,schema:14};
  const peers=Array.from({length:7},(_,i)=>({uuid:`00000000-0000-4000-8000-${String(i+10).padStart(12,"0")}`,core:`core-${i}`}));
  const candidate={release,manifestSha256:"d".repeat(64),platformsSha256:"e".repeat(64)},cohort={hub,peers,cohort:scope.cohort};
  const interactive=vi.fn(async (value:ReleaseCandidate,seen:EnrolledScope)=>{expect(value).toEqual(candidate);expect(seen).toEqual(cohort);return {operation:"compatible" as const,controller:session};});
  const approval=await approveRelease(join(root,"release.tgz"),root,{out:()=>{},err:()=>{}},{ports:{candidate:async()=>candidate,enrollment:async()=>cohort,interactive}});
  expect(interactive).toHaveBeenCalledOnce();expect(approval).toMatchObject({archiveSha256:release.archiveSha256,manifestSha256:candidate.manifestSha256,platformsSha256:candidate.platformsSha256});
});

for (const terminal of ["trial-complete","trial-restored"] as const) test(`${terminal} permits a trial retry but never replaces the proof for apply`, async ({onTestFinished}) => {
  const root=mkdtempSync(join(tmpdir(),"deploy-v3-reapprove-"));onTestFinished(()=>rmSync(root,{recursive:true,force:true}));
  const peers=Array.from({length:7},(_,i)=>({uuid:`00000000-0000-4000-8000-${String(i+10).padStart(12,"0")}`,core:`core-${i}`}));
  const input={archiveSha256:"c".repeat(64),releaseSha256:scope.releaseSha256,manifestSha256:"d".repeat(64),platformsSha256:"e".repeat(64),
    hub,peers,controller:session,cohort:scope.cohort,operation:"trial" as const,migration};
  const first=await saveDeployApproval(root,input,()=>"00000000-0000-4000-8000-000000000003"), id=first.attempt;
  const release={archiveSha256:input.archiveSha256,releaseSha256:input.releaseSha256,build:fixtureBuild.join("\n"),pi:"1.6.0",lockSha256:"a".repeat(64),readyAt:1,schema:15};
  const machines=[hub,...peers.map(p=>p.uuid)], pins=Object.fromEntries(machines.map(m=>[m,"a".repeat(64)]));
  const base:FleetSpec={version:2,run:id,hub,archiveSha256:input.archiveSha256,releaseSha256:input.releaseSha256,schema:15,
    build:fixtureBuild,readyAt:1,runtime:"node",...workerPins(id,pins),machines,homes:[],rosterSha256:"a".repeat(64),scopeSha256:"a".repeat(64),
    authoritySha256:"a".repeat(64),settings:pins,drainBudgetMs:120000};
  const spec:MigrationSpec={...base,version:3,generations:Object.fromEntries(machines.map(m=>[m,1])),cutPin:{attempt:id,sha256:"b".repeat(64),bytes:42},
    cut:{id:"ledger-v15",mode:"trial",attempt:id,approval:"a".repeat(64),scope:"b".repeat(64),release:release.releaseSha256,old:pins,
      helperManifestSha256:'a'.repeat(64),helper:helperPins(machines,"c".repeat(64)),policy:"d".repeat(64),window:migration.window,environment:"isolated"}};
  const route={socket:join(root,"core.sock"),coreId:"core"}, start={release,approval:first};
  const inputSha256=createHash("sha256").update(canonicalJson({input:start,route})).digest("hex");
  writeFileSync(join(root,"roam/deploy/active.json"),canonicalJson({version:1,run:id,inputSha256,input:start,route,phase:"reserved",startedAt:1}),{mode:0o600});
  await useDeployApproval(root,first,release,"trial",scope.cohort,async()=>({run:id}),migration);
  const next=terminal==="trial-restored" ? input : {...input,operation:"migration" as const,migration:{...migration,mode:"apply" as const}};
  let outcome:"active"|"trial-complete"|"trial-restored"="active";
  const port={readFleetRecordAny:async(path:string)=>{expect(path).toBe(join(root,"roam/deploy/runs",id));return {v:3 as const,spec,outcome};}};
  await expect(saveDeployApproval(root,next,()=>"00000000-0000-4000-8000-000000000004",port)).rejects.toThrow();
  expect(await readApproval(root,input.archiveSha256)).toEqual(first);
  if (terminal==="trial-complete") {
    outcome="trial-complete";
    await expect(saveDeployApproval(root,next,()=>"00000000-0000-4000-8000-000000000004",port)).rejects.toThrow("new-trial-required");
    expect(await readApproval(root,input.archiveSha256)).toEqual(first);
    return;
  }
  outcome=terminal;
  const fresh=await saveDeployApproval(root,next,()=>"00000000-0000-4000-8000-000000000004",port);
  expect(fresh.attempt).not.toBe(first.attempt);
  expect(await readApproval(root,input.archiveSha256)).toEqual(fresh);
});

test("reapproval archives a consumed approval only after its run terminates", async ({onTestFinished}) => {
  const root=mkdtempSync(join(tmpdir(),"deploy-reapprove-"));
  onTestFinished(()=>rmSync(root,{recursive:true,force:true}));
  const peers=Array.from({length:7},(_,i)=>({uuid:`00000000-0000-4000-8000-${String(i+10).padStart(12,"0")}`,core:`core-${i}`}));
  const input={archiveSha256:"c".repeat(64),releaseSha256:scope.releaseSha256,manifestSha256:"d".repeat(64),platformsSha256:"e".repeat(64),
    hub,peers,controller:session,cohort:scope.cohort,operation:"trial" as const,migration,
    decision:{project:"fixture",session,number:173,revision:1,answerSeq:1}};
  const first=await saveDeployApproval(root,input,()=>"00000000-0000-4000-8000-000000000003");
  const release={archiveSha256:input.archiveSha256,releaseSha256:input.releaseSha256,build:fixtureBuild.join("\n"),pi:"1.6.0",lockSha256:"a".repeat(64),readyAt:1,schema:14};
  const id="00000000-0000-4000-8000-000000000005",dir=join(root,"roam/deploy/runs",id);
  mkdirSync(dir,{recursive:true,mode:0o700});
  const machines=[hub,...peers.map(p=>p.uuid)], pins=Object.fromEntries(machines.map(m=>[m,"a".repeat(64)]));
  const spec:FleetSpec={version:2,run:id,hub,archiveSha256:input.archiveSha256,releaseSha256:input.releaseSha256,schema:14,
    build:fixtureBuild,readyAt:1,runtime:"node",...workerPins(id,pins),machines,homes:[],rosterSha256:"a".repeat(64),scopeSha256:"a".repeat(64),
    authoritySha256:"a".repeat(64),settings:pins,drainBudgetMs:120000};
  let fleet=await openRun(dir,spec);
  const route={socket:join(root,"core.sock"),coreId:"core"}, start={release,approval:first};
  const inputSha256=createHash("sha256").update(canonicalJson({input:start,route})).digest("hex");
  writeFileSync(join(root,"roam/deploy/active.json"),canonicalJson({version:1,run:id,inputSha256,input:start,route,phase:"reserved",startedAt:1}),{mode:0o600});
  await useDeployApproval(root,first,release,"trial",scope.cohort,async()=>({run:id}),migration);
  await expect(saveDeployApproval(root,input,()=>"00000000-0000-4000-8000-000000000004")).rejects.toThrow();
  fleet=await closeRun(fleet,"cancelled");
  expect(fleet.outcome).toBe("cancelled");
  await expect(saveDeployApproval(root,input,()=>"00000000-0000-4000-8000-000000000004")).rejects.toThrow();
  expect(await readApproval(root,input.archiveSha256)).toEqual(first);
  linkSync(join(root,"roam/deploy/approvals",`${input.archiveSha256}.json`),join(root,"roam/deploy/approval-archive",`${first.attempt}.json`));
  const fresh=await saveDeployApproval(root,{...input,decision:{...input.decision,number:174}},()=>"00000000-0000-4000-8000-000000000004");
  expect(fresh.attempt).not.toBe(first.attempt);
  expect(await readApproval(root,input.archiveSha256)).toEqual(fresh);
});
