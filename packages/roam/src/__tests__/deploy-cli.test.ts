import { piSessionId } from "./deploy-session-fixture";
import {nativeFixture} from './deploy-native-fixture';
import {helperPins} from './deploy-helper-fixture';
import {idleRestarters} from './deploy-restarter-fixture';
import { describeCutScope, type Scope } from "../deploy-cut-approval";
import { existsSync, linkSync, unlinkSync, chmodSync, symlinkSync } from "node:fs";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, onTestFinished, test, vi } from "vitest";
import { main } from "../cli";
import { installedOwner } from '../deploy-hub-install';
import { drive, runDeploy, type DeployPorts } from "../deploy-cli";
import { readApproval } from "../deploy-release";
import { approveRelease, saveDeployApproval, type MigrationApproval } from "../deploy-approve";
import { openRun, workerPins, type FleetSpec } from "../fleet-record";
import { fixtureBuild } from "./deploy-fakes";
import { canonicalJson } from "../deploy-wire";

vi.mock("@spider/herdr/sessions/id-lock", async importOriginal => ({
  ...await importOriginal<typeof import("@spider/herdr/sessions/id-lock")>(),
  localBootId: async () => "00000000-0000-4000-8000-000000000009",
}));

const run = "00000000-0000-4000-8000-000000000003";
const hub = "00000000-0000-4000-8000-000000000001";
const sha = "a".repeat(64);

test('retirement selection checks enrollment and rejects mixed or relative arguments',async({onTestFinished})=>{
  const root=mkdtempSync(join(tmpdir(),'select-cli-'));
  onTestFinished(()=>rmSync(root,{recursive:true,force:true}));
  const protect=join(root,'protect.txt'),out=join(root,'out');
  mkdirSync(out,{mode:0o700});writeFileSync(protect,'',{mode:0o600});
  const messages:string[]=[];
  const call=(...args:string[])=>runDeploy(root,['--select-retire',...args],{out:s=>messages.push(s),err:s=>messages.push(s)});
  const args=['--protect',protect,'--out',out];
  expect(await call(...args,'--trial')).toBe(2);
  expect(await call(...args,'--protect',protect)).toBe(2);
  expect(await call('--protect','local','--out',out)).toBe(2);
  for(const flag of ['--release','--resume','--approve']) expect(await call(...args,flag,out)).toBe(2);
  const link=join(root,'alias');symlinkSync(out,link);
  for (const bad of ['relative','/',link,join(link,'absent'),`${link}/../other`])
    expect(await call(...args,'--disposable-prefix',bad)).toBe(2);
  expect(await call('--disposable-prefix',`${out}/./`,...args,'--disposable-prefix',join(root,'missing'),'--disposable-prefix',out)).toBe(1);
  expect(messages.at(-1)).toContain('admission-not-enrolled');
  expect(await runDeploy(root,['--status',run,'--disposable-prefix',out],{out:()=>{},err:()=>{}})).toBe(2);
  expect(await call(...args)).toBe(1);
  expect(messages.at(-1)).toContain('admission-not-enrolled');
});

test("public status reads the existing run without changing it", async ({ onTestFinished }) => {
  const root = mkdtempSync(join(tmpdir(), "deploy-cli-"));
  onTestFinished(() => { vi.unstubAllEnvs(); rmSync(root, { recursive: true, force: true }); });
  vi.stubEnv("SPIDER_GLOBAL_ROOT", root);
  const dir = join(root, "roam", "deploy", "runs", run);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const spec: FleetSpec = { version: 2, run, hub, archiveSha256: sha, releaseSha256: sha, schema: 14,
    build: fixtureBuild, readyAt: 1, runtime: "node", ...workerPins(run, { [hub]: sha }),
    machines: [hub], homes: [], rosterSha256: sha, scopeSha256: sha, authoritySha256: sha,
    settings: { [hub]: sha }, drainBudgetMs: 120000 };
  await openRun(dir, spec);
  const before = readFileSync(join(dir, "fleet.json"));
  const out: string[] = [], err: string[] = [];
  const result = await main(["roam", "deploy", "--status", run], { out: s => out.push(s), err: s => err.push(s) });
  expect(result).toBe(3);
  expect(JSON.parse(out.join(""))).toMatchObject({ run, phase: "status", outcome: "active" });
  expect(readFileSync(join(dir, "fleet.json"))).toEqual(before);
});

test("the saved owner binds its root before acquiring the run", async ({ onTestFinished }) => {
  const root = mkdtempSync(join(tmpdir(), "deploy-owner-cli-"));
  onTestFinished(() => rmSync(root, { recursive:true, force:true }));
  const calls:string[] = [];
  const io = {out: (_s:string) => {}, err: (_s:string) => {}};
  const ports = {
    async ownerOperation(){return 'compatible' as const;},
    async bindOwner(r:string,id:string) { calls.push(`bind:${r}:${id}`); },
    async ownDeploy(r:string,id:string,drive:(dir:string)=>Promise<void>) {
      calls.push(`own:${r}:${id}`); await drive(join(r,"run"));
    },
    async drive(dir:string) { calls.push(`drive:${dir}`); },
  };
  expect(await runDeploy(root,["--own",run,"--root",root],io,ports)).toBe(0);
  expect(calls).toEqual([`bind:${root}:${run}`,`own:${root}:${run}`,`drive:${root}/run`]);
});

test('the owner names a broker hold without printing untrusted errors',async()=>{
  const root='/synthetic',errors:string[]=[];
  for(const message of ['v14-broker-silent','v14-broker-untrusted']){
    const result=await runDeploy(root,['--own',run,'--root',root],{out(){},err(text){errors.push(text);}},{
      async ownerOperation(){return 'compatible';},async bindOwner(){},async ownDeploy(){throw Error(message);},async drive(){},
    });
    expect(result).toBe(1);
  }
  expect(errors).toEqual(['v14-broker-silent\n','Deploy owner unavailable.\n']);
});

test("the public fleet command exposes status only", async ({ onTestFinished }) => {
  const root=mkdtempSync(join(tmpdir(),"deploy-legacy-"));
  onTestFinished(()=>{vi.unstubAllEnvs();rmSync(root,{recursive:true,force:true});});
  vi.stubEnv("SPIDER_GLOBAL_ROOT",root);
  const io={out:(_s:string)=>{},err:(_s:string)=>{}};
  expect(await main(["roam","fleet","start","--run-dir",join(root,"run"),"--spec",join(root,"spec")],io)).toBe(2);
  expect(await main(["roam","fleet","resume","--run-dir",join(root,"run")],io)).toBe(2);
  expect(()=>readFileSync(join(root,"run","fleet.json"))).toThrow();
});

test("malformed internal jobs are rejected before roaming configuration is opened", async ({ onTestFinished }) => {
  const root = mkdtempSync(join(tmpdir(), "deploy-bad-job-"));
  onTestFinished(() => {vi.unstubAllEnvs(); rmSync(root,{recursive:true,force:true});});
  vi.stubEnv("SPIDER_GLOBAL_ROOT",root);
  const out:string[] = [], err:string[] = [];
  expect(await main(["roam","deploy-job","--role","act","--root","/not-a-grant"],
    {out:s=>out.push(s),err:s=>err.push(s)})).toBe(12);
  expect(out).toEqual([]);
  expect(err).toEqual([]);
});

const fixtureOwner={async checkLaunch(){},async ownerOperation(){return 'trial' as const;},trial:{
  async bindings():Promise<never>{throw Error('not launched');},async pipeline():Promise<never>{throw Error('not launched');},
  async retirementFiles():Promise<never>{throw Error('not launched');},
}};
function trialInput(root:string, peers:{uuid:string;core:string}[],end=Number.MAX_SAFE_INTEGER) {
  const machines=[{uuid:hub,core:"local"},...peers].map(({uuid:id,core})=>({id,core,build:sha}));
  const bytes=canonicalJson({v:2,machines:Object.fromEntries(machines.map(({id,core})=>[id,{platform:id===hub?'darwin':'linux',arch:id===hub?'arm64':'x64',native:nativeFixture(id===hub),nodePath:'/node',restarters:idleRestarters(),reserveBytes:1,
    roots:{approved:[root],transcripts:[],formerWriters:[],state:[]},managers:[{kind:id===hub?'launchd':'systemd',
      id:id===hub?'com.spider.roam.hub':'spider-roam-supervisor.service',owner:501,route:{coreId:core,socket:'/fixture/socket'}}]}]))});
  const policy=createHash('sha256').update(bytes).digest('hex');
  const scope:Scope={machines,controller:piSessionId(1),router:piSessionId(2),command:sha,successor:null,helperManifestSha256:'a'.repeat(64),helper:helperPins(machines.map(m=>m.id),sha),policy,release:sha,environment:"isolated",
    limits:Object.fromEntries(machines.map(m=>[m.id,{partBytes:1234,planBytes:5678}]))};
  const window={start:0,end}, {scopeSha256,contextSha256,environment}=describeCutScope(scope,window);
  const dir=join(root,"roam/deploy/cut-inputs");mkdirSync(dir,{recursive:true,mode:0o700});
  writeFileSync(join(dir,`${policy}.json`),bytes,{mode:0o600,flag:'wx'});
  writeFileSync(join(dir,`${scopeSha256}.json`),canonicalJson(scope),{mode:0o600,flag:"wx"});
  return {scopeSha256,contextSha256,environment,window,mode:"trial" as const};
}

test("a trial refuses before approval consumption without a migration provider", async ({onTestFinished}) => {
  const root=mkdtempSync(join(tmpdir(),"deploy-no-migration-"));
  onTestFinished(()=>rmSync(root,{recursive:true,force:true}));
  const err:string[]=[];let reads=0;
  const args=["--release",join(root,"release.tgz"),"--migration","ledger-v15","--trial","--scope-sha256","1".repeat(64),
    "--context-sha256","2".repeat(64),"--environment","isolated","--window-start","0","--window-end",String(Number.MAX_SAFE_INTEGER)];
  const ports={driverAvailable:()=>true,migrationAvailable:()=>false,async enrollment(){reads++;throw Error("unavailable");}};
  expect(await runDeploy(root,args,{out:()=>{},err:s=>err.push(s)},ports)).toBe(1);
  expect(reads).toBe(0);
  expect(err.join("")).toBe("Migration provider unavailable.\n");
});

test.each(["PI_SPIDER_TOP_SESSION_ID","PI_SPIDER_SESSION_ID","PI_SESSION_ID"])("agent approval requires the exact code and %s",async key=>{
  const root=mkdtempSync(join(tmpdir(),"deploy-agent-"));
  onTestFinished(()=>{vi.unstubAllEnvs();rmSync(root,{recursive:true,force:true});});
  for(const name of ["PI_SPIDER_TOP_SESSION_ID","PI_SPIDER_SESSION_ID","PI_SESSION_ID"])vi.stubEnv(name,undefined);
  const controller=piSessionId(1),file=join(root,"release.tgz"),code="0123456789ab";
  vi.stubEnv(key,controller);
  const release={archiveSha256:code+"b".repeat(52),releaseSha256:sha,build:fixtureBuild.join("\n"),pi:"1.2.3",lockSha256:sha,readyAt:1,schema:14};
  const peers=Array.from({length:7},(_,i)=>({uuid:`00000000-0000-4000-8000-${String(i+10).padStart(12,"0")}`,core:`core-${i}`}));
  const ports={candidate:async()=>({release,manifestSha256:sha,platformsSha256:sha}),enrollment:async()=>({hub,peers,cohort:["a","b","c","d","e","f","g","h"]})};
  const io={out:()=>{},err:()=>{}};
  const call=(...flags:string[])=>runDeploy(root,["--approve",file,...flags],io,{
    approveRelease:(tgz,r,io,options)=>approveRelease(tgz,r,io,{...options,ports}),
  });
  const flags=["--controller",controller,"--archive-code",code];
  expect(await call(...flags,"--decision","D1")).toBe(2);
  expect(await call(...flags.slice(0,2))).toBe(2);
  expect(await call(...flags.slice(2))).toBe(2);
  expect(await call(...flags,"--archive-code",code)).toBe(2);
  expect(await call("--controller",piSessionId(2),"--archive-code",code)).toBe(1);
  expect(await call("--controller",controller,"--archive-code","0123456789ac")).toBe(1);
  await expect(readApproval(root,release.archiveSha256)).rejects.toThrow("approval-missing");
  expect(await call(...flags)).toBe(0);
  expect(await readApproval(root,release.archiveSha256)).toMatchObject({controller});
});

test("an agent-approved trial consumes its exact attempt and rejects changed or repeated inputs", async ({ onTestFinished }) => {
  const root = mkdtempSync(join(tmpdir(), "deploy-start-cli-"));
  onTestFinished(() => {vi.unstubAllEnvs();rmSync(root,{recursive:true,force:true});});
  vi.stubEnv("PI_SPIDER_TOP_SESSION_ID",piSessionId(1));
  const cohort = ["alpha","beta","delta","epsilon","eta","gamma","theta","zeta"];
  const peers = Array.from({length:7},(_,i) => ({uuid:`00000000-0000-4000-8000-${String(i+10).padStart(12,"0")}`,core:`core-${i}`}));
  const migration=trialInput(root,peers);
  const release = {archiveSha256:sha,releaseSha256:sha,build:fixtureBuild.join("\n"),pi:"1.2.3",lockSha256:sha,readyAt:1,schema:14};
  let starts = 0, cached = 0; const out:string[] = [], err:string[] = [];
  const io = {out:(s:string)=>out.push(s),err:(s:string)=>err.push(s)};
  const enrollment=async()=>({hub,peers,cohort});
  const ports = {...fixtureOwner,async readRelease(){return release;},enrollment,
    approveRelease:(tgz,r,io,options)=>approveRelease(tgz,r,io,{...options,ports:{enrollment,
      candidate:async()=>({release,manifestSha256:"b".repeat(64),platformsSha256:"c".repeat(64)})}}),
    async cacheInputs(){cached++;return join(root,"cached.tgz");},
    async launchDeploy(_root:string,chosen:unknown){expect(cached).toBe(1);expect(chosen).toEqual({release,approval});starts++;return {run,cli:"saved resume"};},
    } satisfies DeployPorts;
  const file = join(root,"release.tgz"),pins=["--scope-sha256",migration.scopeSha256,"--context-sha256",migration.contextSha256,
    "--environment",migration.environment,"--window-start","0","--window-end",String(migration.window.end)];
  const source=join(root,"roam/deploy/cut-inputs",`${migration.scopeSha256}.json`);
  expect(await runDeploy(root,["--approve",file,"--controller",piSessionId(1),"--archive-code","aaaaaaaaaaaa",
    "--migration","ledger-v15","--mode","trial","--scope",source,...pins],io,ports)).toBe(0);
  const approval=await readApproval(root,sha);
  const binding=JSON.parse(readFileSync(join(root,"roam/deploy/approval-bindings",`${approval.attempt}.json`),"utf8"));
  expect(binding).toMatchObject({approvedBy:"agent",decision:null,operation:"trial",migration,cohort,releaseSha256:sha,
    approval:{controller:piSessionId(1),archiveSha256:sha,manifestSha256:"b".repeat(64),platformsSha256:"c".repeat(64)}});
  const trial=["--release",file,"--migration","ledger-v15","--trial",...pins];
  expect(await runDeploy(root,["--release",file,"--migration","ledger-v15",...pins],io,ports)).toBe(1);
  expect(await runDeploy(root,["--release",file,"--migration","ledger-v15","--trial",...pins.slice(0,3),"3".repeat(64),...pins.slice(4)],io,ports)).toBe(1);
  expect(starts).toBe(0);
  expect(await runDeploy(root,trial,io,{...ports,driverAvailable:()=>false})).toBe(1);
  expect(starts).toBe(0);
  expect(cached).toBe(0);
  const cut=join(root,"roam/deploy/runs",approval.attempt,"cut.json");
  const used=join(root,"roam/deploy/approval-attempts",`${approval.attempt}.json`);
  const installed=installedOwner(root);
  const errors:string[]=[];
  expect(await runDeploy(root,trial,{...io,err:s=>errors.push(s)},{...ports,...installed,cacheInputs:async()=>file})).toBe(1);
  expect(existsSync(used)).toBe(false);
  expect(errors.join('')).toContain('trial-site-bindings-missing');
  const sourceDir=join(root,'roam/deploy/cut-inputs');
  const policyPath=join(sourceDir,`${JSON.parse(readFileSync(join(sourceDir,`${migration.scopeSha256}.json`),'utf8')).policy}.json`);
  const valid=readFileSync(policyPath);
  const incomplete=JSON.parse(valid.toString());
  delete incomplete.machines[hub].restarters.channels.login;
  for (const invalid of [null,{v:1,machines:{}},{v:2,machines:{}},incomplete]) {
    if(existsSync(policyPath))unlinkSync(policyPath);
    if(invalid)writeFileSync(policyPath,canonicalJson(invalid),{mode:0o600,flag:'wx'});
    expect(await runDeploy(root,trial,io,{...ports,cacheInputs:async()=>file})).toBe(1);
    expect(err.at(-1)).toContain('trial-policy-invalid');
    expect(existsSync(used)).toBe(false);
  }
  unlinkSync(policyPath);writeFileSync(policyPath,valid,{mode:0o600,flag:'wx'});
  for (const reason of ['active-run-exists','route-unavailable']) {
    expect(await runDeploy(root,trial,io,{...ports,cacheInputs:async()=>file,async checkLaunch(){throw Error(reason);}})).toBe(1);
    expect(existsSync(used)).toBe(false);
  }
  expect(await runDeploy(root,trial,io,{...ports,trial:undefined})).toBe(1);
  expect(existsSync(used)).toBe(false);
  let interrupted=false;
  expect(await runDeploy(root,trial,io,{...ports,async cacheInputs(){
    interrupted=existsSync(cut) && !existsSync(used);throw Error("interrupted");
  }})).toBe(1);
  expect(interrupted).toBe(true);
  expect(existsSync(used)).toBe(false);
  const retained=readFileSync(cut);
  const inputPath=join(root,"roam/deploy/cut-inputs",`${migration.scopeSha256}.json`);
  const saved=readFileSync(inputPath);
  unlinkSync(inputPath);
  expect(await runDeploy(root,trial,io,ports)).toBe(1);
  writeFileSync(inputPath,"{}",{mode:0o600});
  expect(await runDeploy(root,trial,io,ports)).toBe(1);
  unlinkSync(inputPath);writeFileSync(inputPath,saved,{mode:0o600});
  expect(starts).toBe(0);
  expect(existsSync(used)).toBe(false);
  expect(await runDeploy(root,trial,io,ports)).toBe(3);
  expect(existsSync(used)).toBe(true);
  expect(readFileSync(cut)).toEqual(retained);
  expect(JSON.parse(out.at(-1)!)).toMatchObject({run,outcome:"pending"});
  expect(await runDeploy(root,trial,io,ports)).toBe(1);
  expect(starts).toBe(1);
  expect(cached).toBe(1);
  let resumes=0;
  expect(await runDeploy(root,["--resume",run],io,{...ports,driverAvailable:()=>false,async launchDeploy(){resumes++;return {run,cli:"resume"};}})).toBe(1);
  expect(resumes).toBe(0);
  expect(await runDeploy(root,["--resume",run],io,{...fixtureOwner,async launchDeploy(){resumes++;return {run,cli:"resume"};}})).toBe(3);
  expect(resumes).toBe(1);
  expect(await runDeploy(root,["--resume",run,"--release",file],io,ports)).toBe(2);
});

test("a migration window that closes during caching cannot launch", async ({onTestFinished}) => {
  const root=mkdtempSync(join(tmpdir(),"deploy-window-"));const clock=vi.spyOn(Date,"now").mockReturnValue(100);
  onTestFinished(()=>{clock.mockRestore();rmSync(root,{recursive:true,force:true});});
  const cohort=["alpha","beta","delta","epsilon","eta","gamma","theta","zeta"];
  const peers=Array.from({length:7},(_,i)=>({uuid:`00000000-0000-4000-8000-${String(i+10).padStart(12,"0")}`,core:`core-${i}`}));
  const migration=trialInput(root,peers,200);
  await saveDeployApproval(root,{archiveSha256:sha,releaseSha256:sha,manifestSha256:sha,platformsSha256:sha,hub,peers,controller:piSessionId(1),cohort,operation:"trial",migration},()=>"00000000-0000-4000-8000-000000000005");
  const release={archiveSha256:sha,releaseSha256:sha,build:fixtureBuild.join("\n"),pi:"1.6.0",lockSha256:sha,readyAt:1,schema:14};
  let starts=0;
  const ports={...fixtureOwner,driverAvailable:()=>true,migrationAvailable:()=>true,readRelease:async()=>release,enrollment:async()=>({hub,peers,cohort}),
    cacheInputs:async()=>{clock.mockReturnValue(200);return join(root,"cached.tgz");},
    launchDeploy:async()=>{starts++;return {run,cli:"resume"};}};
  const args=["--release",join(root,"release.tgz"),"--migration","ledger-v15","--trial","--scope-sha256",migration.scopeSha256,
    "--context-sha256",migration.contextSha256,"--environment","isolated","--window-start","0","--window-end","200"];
  expect(await runDeploy(root,args,{out:()=>{},err:()=>{}},ports)).toBe(1);expect(starts).toBe(0);
});

test("the approval entry forwards one decision and refuses extra flags", async ({ onTestFinished }) => {
  const root=mkdtempSync(join(tmpdir(),"deploy-approve-cli-"));
  onTestFinished(()=>rmSync(root,{recursive:true,force:true}));
  const file=join(root,"release.tgz"), out:string[]=[], err:string[]=[];
  const io={out:(s:string)=>out.push(s),err:(s:string)=>err.push(s)};
  let calls=0;
  const approval={version:1 as const,attempt:run,archiveSha256:sha,manifestSha256:sha,platformsSha256:sha,hub,peers:[],controller:piSessionId(1)};
  const ports={async approveRelease(tgz:string,r:string,_io:unknown,options:{decision?:string}) {
    expect([tgz,r,options.decision]).toEqual([file,root,"D173"]); calls++; return approval;
  }};
  expect(await runDeploy(root,["--approve",file,"--decision","D173"],io,ports)).toBe(0);
  expect(JSON.parse(out.at(-1)!)).toMatchObject({outcome:"approved",archiveSha256:sha});
  expect(await runDeploy(root,["--approve",file,"--decision","D173","--decision","D174"],io,ports)).toBe(2);
  expect(calls).toBe(1);
});

test("migration approval requires and forwards the full context", async ({onTestFinished}) => {
  const root=mkdtempSync(join(tmpdir(),"deploy-migration-cli-"));onTestFinished(()=>rmSync(root,{recursive:true,force:true}));
  const file=join(root,"release.tgz"),out:string[]=[];
  const peers=Array.from({length:7},(_,i)=>({uuid:`00000000-0000-4000-8000-${String(i+10).padStart(12,"0")}`,core:`core-${i}`}));
  const migration=trialInput(root,peers);
  const cached=join(root,"roam/deploy/cut-inputs",`${migration.scopeSha256}.json`),source=join(root,"scope.json");
  const bytes=readFileSync(cached);unlinkSync(cached);writeFileSync(source,bytes,{mode:0o600});
  const args=["--approve",file,"--decision","D173","--migration","ledger-v15","--mode","trial","--scope",source,"--scope-sha256",migration.scopeSha256,
    "--context-sha256",migration.contextSha256,"--environment",migration.environment,"--window-start","0","--window-end",String(migration.window.end)];
  const approval={version:1 as const,attempt:run,archiveSha256:sha,manifestSha256:sha,platformsSha256:sha,hub,peers:[],controller:piSessionId(1)};
  let calls=0;
  const ports={async approveRelease(_file:string,_root:string,_io:unknown,options:{decision?:string;migration?:MigrationApproval}) {
    calls++;expect(options).toEqual({decision:"D173",migration});return approval;
  }};
  const io={out:(s:string)=>out.push(s),err:(_s:string)=>{}};
  expect(await runDeploy(root,args.filter(x=>x!=="--scope" && x!==source),io,ports)).toBe(2);
  expect(await runDeploy(root,args,io,ports)).toBe(0);
  expect(readFileSync(cached)).toEqual(bytes);
  chmodSync(cached,0o644);expect(await runDeploy(root,args,io,ports)).toBe(1);
  unlinkSync(cached);linkSync(source,cached);expect(await runDeploy(root,args,io,ports)).toBe(1);
  unlinkSync(cached);symlinkSync(source,cached);expect(await runDeploy(root,args,io,ports)).toBe(1);
  unlinkSync(cached);writeFileSync(cached,Buffer.concat([bytes,Buffer.from(" ")]),{mode:0o600});
  expect(await runDeploy(root,args,io,ports)).toBe(1);
  expect(await runDeploy(root,args.slice(0,-2),io,ports)).toBe(2);
  expect(calls).toBe(1);
});

test("status reports a reserved run without creating a fleet record", async ({ onTestFinished }) => {
  const root=mkdtempSync(join(tmpdir(),"deploy-reserved-"));
  onTestFinished(()=>rmSync(root,{recursive:true,force:true}));
  const dir=join(root,"roam/deploy/runs",run);mkdirSync(dir,{recursive:true,mode:0o700});
  const release={archiveSha256:sha,releaseSha256:sha,build:fixtureBuild.join("\n"),pi:"1.6.0",lockSha256:sha,readyAt:1,schema:14};
  const approval={version:1,attempt:"00000000-0000-4000-8000-000000000005",archiveSha256:sha,manifestSha256:sha,platformsSha256:sha,hub,peers:[],controller:piSessionId(1)};
  const input={release,approval},route={socket:join(root,"core.sock"),coreId:"core"};
  const inputSha256=createHash("sha256").update(canonicalJson({input,route})).digest("hex");
  const file=join(root,"roam/deploy/active.json"), before=Buffer.from(canonicalJson({version:1,run,inputSha256,input,route,phase:"reserved",startedAt:1}));
  writeFileSync(file,before,{mode:0o600});
  const out:string[]=[],err:string[]=[],io={out:(s:string)=>out.push(s),err:(s:string)=>err.push(s)};
  expect(await runDeploy(root,["--status",run],io)).toBe(3);
  expect(JSON.parse(out.join(""))).toMatchObject({run,outcome:"active",reason:"pending"});
  expect(readFileSync(file)).toEqual(before);
  expect(()=>readFileSync(join(dir,"fleet.json"))).toThrow();
  rmSync(dir,{recursive:true});out.length=0;
  expect(await runDeploy(root,["--status",run],io)).toBe(1);
  expect(JSON.parse(out.join(""))).toMatchObject({outcome:"blocked",reason:"unavailable"});
});

test("preflight accepts the exact approved peer machine set", async ({onTestFinished}) => {
  const root=mkdtempSync(join(tmpdir(),"deploy-peers-"));
  onTestFinished(()=>rmSync(root,{recursive:true,force:true}));
  const dir=join(root,"roam/deploy/runs",run);mkdirSync(dir,{recursive:true,mode:0o700});
  const peer="00000000-0000-4000-8000-000000000008", readyAt=Date.now()-1;
  const release={archiveSha256:sha,releaseSha256:sha,build:fixtureBuild.join("\n"),pi:"1.6.0",lockSha256:sha,readyAt,schema:14};
  const approval={version:1,attempt:"00000000-0000-4000-8000-000000000005",archiveSha256:sha,manifestSha256:sha,platformsSha256:sha,hub,peers:[{uuid:peer,core:"core"}],controller:piSessionId(1)};
  const input={release,approval},route={socket:join(root,"core.sock"),coreId:"core"};
  const inputSha256=createHash("sha256").update(canonicalJson({input,route})).digest("hex");
  writeFileSync(join(root,"roam/deploy/active.json"),canonicalJson({version:1,run,inputSha256,input,route,phase:"reserved",startedAt:readyAt}),{mode:0o600});
  const spec:FleetSpec={version:2,run,hub,archiveSha256:sha,releaseSha256:sha,schema:14,build:fixtureBuild,readyAt,runtime:"node",
    ...workerPins(run,{[hub]:sha,[peer]:sha}),machines:[hub,peer],homes:[],rosterSha256:sha,scopeSha256:sha,authoritySha256:sha,settings:{[hub]:sha,[peer]:sha},drainBudgetMs:120000};
  const pass={ok:true as const};
  const ports={prepare:async()=>({spec,preconditions:async()=>({census:{homes:[]},reservation:pass,authority:pass,
    compatibility:{ok:false as const,reason:"node-unavailable"},sites:new Map([hub,peer].map(id=>[id,{at:Date.now(),inhibition:pass,routerHandoff:pass,reloadDrain:pass}]))}),
    target:async()=>{throw Error("no job should start");},upload:async()=>{throw Error("no upload");}})};
  await expect(drive(dir,ports)).resolves.toBeUndefined();
  expect((await openRun(dir)).spec.machines).toEqual([hub,peer]);
});

test("the preflight driver records an in-flight job without reaching pause", async ({ onTestFinished }) => {
  const root=mkdtempSync(join(tmpdir(),"deploy-drive-"));
  onTestFinished(()=>rmSync(root,{recursive:true,force:true}));
  const dir=join(root,"roam/deploy/runs",run);mkdirSync(dir,{recursive:true,mode:0o700});
  const readyAt=Date.now()-1;
  const release={archiveSha256:sha,releaseSha256:sha,build:fixtureBuild.join("\n"),pi:"1.6.0",lockSha256:sha,readyAt,schema:14};
  const approval={version:1,attempt:"00000000-0000-4000-8000-000000000005",archiveSha256:sha,manifestSha256:sha,platformsSha256:sha,hub,peers:[],controller:piSessionId(1)};
  const input={release,approval},route={socket:join(root,"core.sock"),coreId:"core"};
  const inputSha256=createHash("sha256").update(canonicalJson({input,route})).digest("hex");
  writeFileSync(join(root,"roam/deploy/active.json"),canonicalJson({version:1,run,inputSha256,input,route,phase:"reserved",startedAt:readyAt}),{mode:0o600});
  const spec:FleetSpec={version:2,run,hub,archiveSha256:sha,releaseSha256:sha,schema:14,build:fixtureBuild,readyAt,runtime:"node",
    ...workerPins(run,{[hub]:sha}),machines:[hub],homes:[],rosterSha256:sha,scopeSha256:sha,authoritySha256:sha,settings:{[hub]:sha},drainBudgetMs:120000};
  const site={root,agentDir:root,machine:hub,role:"hub" as const,runDir:join(root,"roam/deploy/runs")};
  const stage={archiveSha256:sha,workerSha256:sha,node:{path:"/node",sha256:sha},manifest:{artifact:{name:"tree.json",sha256:sha,bytes:1},from:spec.bootstrap[hub]}};
  let starts=0;
  const jobs={async startJob(){starts++;return {state:"unknown" as const,reason:"pending"};},
    async readReceipt(){return starts ? {state:"in-flight" as const,started:{pid:42,birth:"linux:1"}} : {state:"absent" as const};}};
  const pass={ok:true as const};let compatible=false,badStage=true;
  const ports={prepare:async()=>({spec,preconditions:async()=>({census:{homes:[]},reservation:pass,authority:pass,
      compatibility:compatible ? pass : {ok:false as const,reason:"node-unavailable"},
      sites:new Map([[hub,{at:Date.now(),inhibition:pass,routerHandoff:pass,reloadDrain:pass}]])}),
    target:async()=>({site,stage:badStage ? {...stage,workerSha256:"b".repeat(64)} : stage,verify:async()=>pass,route:null,local:jobs}),
    upload:async()=>{}})};
  await drive(dir,ports);
  expect(starts).toBe(0);
  const before=readFileSync(join(dir,"fleet.json")),out:string[]=[];
  expect(await runDeploy(root,["--status",run],{out:s=>out.push(s),err:()=>{}})).toBe(1);
  expect(JSON.parse(out.join(""))).toMatchObject({run,outcome:"blocked",reason:"node-unavailable"});
  expect(readFileSync(join(dir,"fleet.json"))).toEqual(before);
  compatible=true;
  await expect(drive(dir,ports)).rejects.toThrow();
  expect(starts).toBe(0);
  badStage=false;
  await drive(dir,ports);
  const saved=await openRun(dir);
  expect(starts).toBe(1);
  expect(saved.targets[0].history.map(row=>[row.intent.step,row.result?.kind])).toEqual([["preflight","observe"]]);
  expect(saved.targets[0].history.some(row=>row.intent.step==="pause")).toBe(false);
  out.length=0;
  expect(await runDeploy(root,["--status",run],{out:s=>out.push(s),err:()=>{}})).toBe(3);
  expect(JSON.parse(out.join(""))).toMatchObject({run,outcome:"active",reason:"unknown-effect"});
});
