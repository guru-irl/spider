import {normalizeDisposablePrefixes,runSelectRetire} from './deploy-select';
import {readRecoveryHold} from './deploy-recovery-hold';
import {MacSwitchHold} from './deploy-mac-switch';
import { enrollmentPolicy } from './deploy-hub-enrollment';
import {ForwardOnly} from './deploy-ledger-intent';
import {approvePlan,waitingForPlan} from './deploy-apply-decision';
import { driveTrial, type TrialOwnerIO } from "./deploy-trial-compose";
import { isDeepStrictEqual } from "node:util";
import { closeSync, constants, fsyncSync, linkSync, lstatSync, openSync, readdirSync, realpathSync, unlinkSync, writeFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";
import { withProcessLock } from "@spider/herdr/sessions/registry";
import { isMachineId } from "./machine-id";
import { fleetStatus } from "./fleet-status";
import { blockedTrial, planCommand, ownerOperation, checkLaunch, bindOwner, launchDeploy, ownDeploy, readRoute } from "./deploy-owner";
import { readFleetRecordAny, buildLines, openRun, reasons, transition, workerFor, type FleetRun, type FleetSpec, type Reason } from "./fleet-record";
import { advance, foldReceipt, pinnedRequest, type AdvancePorts, type PreconditionSource } from "./fleet-step";
import { privateBytes, privateDirectory } from "./fleet-observe";
import { settle, type SettleContext } from "./deploy-action";
import type { DeployRoute } from "./deploy-route";
import { readApproval, readRelease, type Approval, type Release } from "./deploy-release";
import { observedScope, type EnrolledMachine } from "./deploy-compose";
import { retainedRunCut, approveRelease, saveCutInput, cacheDeployInputs, requireMigrationWindow, useDeployApproval, type ApprovalOptions, type DeployOperation, type MigrationApproval } from "./deploy-approve";
import { serviceHold, brokerHold, canonicalJson, encodeRequest, parseRequest, strictFleetJson, type IO, type Request } from "./deploy-wire";

export type EnrolledScope = {hub:string;peers:readonly {uuid:string;core:string}[];cohort:readonly string[]; enrollment?:readonly EnrolledMachine[]};
export type DeployPorts = {
  trial?:TrialOwnerIO;
  checkLocal?(file:string,migration:MigrationApproval):Promise<Release>;
  prepareOwner?(operation:DeployOperation):Promise<void>;
  checkLaunch?:typeof checkLaunch;
  ownerOperation?:typeof ownerOperation;
  bindOwner?:typeof bindOwner;
  ownDeploy?:typeof ownDeploy;
  drive?:(dir:string)=>Promise<void>;
  readRelease?:typeof readRelease;
  enrollment?:(root:string)=>Promise<EnrolledScope>;
  launchDeploy?:typeof launchDeploy;
  migrationAvailable?:()=>boolean;
  driverAvailable?:()=>boolean;
  approveRelease?:(tgz:string,root:string,io:IO,options:ApprovalOptions)=>Promise<Approval>;
  cacheInputs?:typeof cacheDeployInputs;
};

function holdNames(run:FleetRun):string[] {
  const dir = join(run.directory,"driver-holds");
  if (!lstatSync(dir,{throwIfNoEntry:false})) return [];
  const all = readdirSync(dir);
  if (all.length > 1024) throw Error("evidence-conflict");
  return all.filter(name=>new RegExp(`^${run.revision}-(?:0|[1-9][0-9]*)\\.json$`).test(name))
    .sort((a,b)=>Number(a.slice(a.indexOf("-")+1,-5))-Number(b.slice(b.indexOf("-")+1,-5)));
}
function writeHold(run:FleetRun,reason:Reason):void {
  const dir = join(run.directory,"driver-holds"); privateDirectory(dir);
  const names = holdNames(run), sequence = names.length ? Number(names.at(-1)!.slice(names.at(-1)!.indexOf("-")+1,-5))+1 : 0;
  if (!Number.isSafeInteger(sequence) || sequence > 1023) throw Error("evidence-conflict");
  const file = join(dir,`${run.revision}-${sequence}.json`), temp = join(dir,`${randomUUID()}.new`);
  const bytes = Buffer.from(canonicalJson({version:1,run:run.spec.run,specSha256:run.specSha256,revision:run.revision,reason}));
  const fd = openSync(temp,constants.O_WRONLY|constants.O_CREAT|constants.O_EXCL|constants.O_NOFOLLOW,0o600);
  try {writeFileSync(fd,bytes);fsyncSync(fd);} finally {closeSync(fd);}
  try {linkSync(temp,file);} finally {unlinkSync(temp);}
  const parent = openSync(dir,constants.O_RDONLY|constants.O_DIRECTORY|constants.O_NOFOLLOW);
  try {fsyncSync(parent);} finally {closeSync(parent);}
  if (!privateBytes(file,4096).equals(bytes)) throw Error("evidence-conflict");
}
function readHold(run:FleetRun):Reason|undefined {
  const name = holdNames(run).at(-1);
  if (!name) return undefined;
  const bytes = privateBytes(join(run.directory,"driver-holds",name),4096);
  const value = strictFleetJson(bytes) as {version:unknown;run:unknown;specSha256:unknown;revision:unknown;reason:unknown};
  if (!value || Object.keys(value).sort().join() !== "reason,revision,run,specSha256,version" || value.version !== 1 ||
      value.run !== run.spec.run || value.specSha256 !== run.specSha256 || value.revision !== run.revision ||
      !reasons.includes(value.reason as Reason) || !bytes.equals(Buffer.from(canonicalJson(value)))) throw Error("evidence-conflict");
  return value.reason as Reason;
}

export type PreflightTarget = SettleContext & {route:DeployRoute|null};
export type PreflightDriverPorts = {
  prepare(directory:string):Promise<{
    spec:FleetSpec; preconditions:PreconditionSource; inputsSha256?:AdvancePorts["inputsSha256"];
    target(run:FleetRun,machine:FleetSpec["hub"]):Promise<PreflightTarget>;
    upload(run:FleetRun,request:Request,target:PreflightTarget):Promise<void>;
  }>;
};

/** A22 supplies snapshot, verified stage, input transfer and the A08 hub launcher. */
export async function drive(directory:string,ports?:PreflightDriverPorts):Promise<void> {
  if (!ports) throw Error("driver-unavailable");
  const dir = resolve(directory), id = basename(dir), root = dirname(dirname(dirname(dirname(dir))));
  if (!isMachineId(id) || dir !== join(root,"roam","deploy","runs",id)) throw Error("invalid-input");
  await withProcessLock(dir,"deploy-driver",async () => {
    await readRoute(root,id);
    const active = strictFleetJson(privateBytes(join(root,"roam","deploy","active.json"),1048576)) as {input:{release:Release;approval:Approval}};
    const prepared = await ports.prepare(dir), spec = prepared.spec;
    const {release,approval} = active.input;
    if (spec.run !== id || spec.hub !== approval.hub || spec.archiveSha256 !== release.archiveSha256 ||
        spec.releaseSha256 !== release.releaseSha256 || spec.schema !== release.schema || spec.readyAt !== release.readyAt ||
        !isDeepStrictEqual(spec.build,buildLines(release.build)) ||
        !isDeepStrictEqual([...spec.machines].sort(),[approval.hub,...approval.peers.map(peer=>peer.uuid)].sort())) throw Error("input-conflict");
    let run = await openRun(dir,spec);
    for (const machine of spec.machines) workerFor(run,machine);
    for (let round=0;round<spec.machines.length*3+2;round++) {
      if (run.targets.every(t=>t.history.some(e=>e.intent.step === "stage" && e.result?.kind === "success"))) return;
      if (run.targets.some(t=>t.history.some(e=>e.intent.step !== "preflight" && e.intent.step !== "stage"))) throw Error("phase-unavailable");
      const next = await advance(run,undefined,{preconditions:prepared.preconditions,inputsSha256:prepared.inputsSha256});
      run = next;
      if (next.refusal) {writeHold(run,next.refusal);return;}
      let pending = false, progressed = false;
      for (const target of run.targets) {
        const entry = target.history.at(-1);
        if (!entry || entry.result && entry.result.kind !== "observe") continue;
        if (entry.intent.step !== "preflight" && entry.intent.step !== "stage") throw Error("phase-unavailable");
        const bytes = privateBytes(join(dir,"outbox",`${entry.intent.action}.json`),65536), request = parseRequest(bytes);
        const context = await prepared.target(run,target.target), jobs = context.route ?? context.local;
        if (!jobs || (context.route === null) !== (target.target === spec.hub) || context.site.machine !== target.target ||
            (context.site.role === "hub") !== (target.target === spec.hub) || context.site.runDir !== join(context.site.root,"roam/deploy/runs") ||
            context.site.role === "hub" && context.site.root !== root || context.stage.archiveSha256 !== spec.archiveSha256 ||
            context.stage.workerSha256 !== workerFor(run,target.target) || context.stage.manifest.artifact.name !== "tree.json" ||
            context.stage.manifest.artifact.sha256 !== context.stage.workerSha256 ||
            !isDeepStrictEqual(context.stage.manifest.from,spec.bootstrap[target.target])) throw Error("stage-unverified");
        if (!entry.result) {
          const expected = pinnedRequest(run,{target:target.target,step:entry.intent.step,operationId:entry.intent.action,
            ...(entry.intent.session ? {session:entry.intent.session} : {})});
          if (!bytes.equals(encodeRequest(expected))) throw Error("invalid-input");
        }
        const before = await jobs.readReceipt(context.site,request,"act");
        if (before.state === "absent" && !entry.result) {
          await prepared.upload(run,request,context);
          try {await jobs.startJob(context.site,request,context.stage,context.verify);} catch { /* Settlement checks whether publication happened. */ }
        }
        const event = await settle(run,request,context.route,context);
        if (event.kind === "unpublished") run = await transition(dir,run.revision,event);
        else if (event.kind === "observe" && entry.result?.kind === "observe") pending = true;
        else {run = await foldReceipt(run,event);progressed = event.kind !== "observe";if (event.kind === "observe") pending = true;}
      }
      if (pending || !progressed) return;
    }
    throw Error("driver-limit");
  });
}

export async function enrolledScope(root:string):Promise<EnrolledScope> {
  return observedScope(root);
}

const migrationKeys = ["--migration","--scope-sha256","--context-sha256","--environment","--window-start","--window-end"] as const;
function flagValues(args:readonly string[],allowed:readonly string[],trial:boolean):Map<string,string>|null {
  const values = new Map<string,string>();
  for (let i=0;i<args.length;i++) {
    const key = args[i];
    if (values.has(key) || !allowed.includes(key)) return null;
    if (trial && key === "--trial") {values.set(key,"true");continue;}
    const value = args[++i];
    if (!value || value.startsWith("--")) return null;
    values.set(key,value);
  }
  return values;
}
function migrationArgs(values:Map<string,string>,mode:"trial"|"apply"):MigrationApproval|null {
  const sha = values.get("--scope-sha256"), context = values.get("--context-sha256"), environment = values.get("--environment");
  const start = values.get("--window-start"), end = values.get("--window-end");
  if (values.get("--migration") !== "ledger-v15" || !sha || !/^[0-9a-f]{64}$/.test(sha) || !context || !/^[0-9a-f]{64}$/.test(context) ||
      (environment !== "isolated" && environment !== "live") || !start || !end || !/^(?:0|[1-9][0-9]*)$/.test(start) || !/^(?:0|[1-9][0-9]*)$/.test(end) ||
      !Number.isSafeInteger(Number(start)) || !Number.isSafeInteger(Number(end)) || Number(start) >= Number(end)) return null;
  return {scopeSha256:sha,contextSha256:context,environment,window:{start:Number(start),end:Number(end)},mode};
}
function startArgs(args:readonly string[]):{file:string;operation:DeployOperation;migration?:MigrationApproval}|null {
  if (args[0] !== "--release" || !args[1] || !isAbsolute(args[1]) || resolve(args[1]) !== args[1]) return null;
  const values = flagValues(args.slice(2),[...migrationKeys,"--trial"],true);
  if (!values) return null;
  if (!values.has("--migration")) return values.size ? null : {file:args[1],operation:"compatible"};
  const trial = values.has("--trial"), migration = migrationArgs(values,trial ? "trial" : "apply");
  return migration ? {file:args[1],operation:trial ? "trial" : "migration",migration} : null;
}
function approvalArgs(args:readonly string[]):({file:string;scope?:string} & ApprovalOptions)|null {
  if (args[0] !== "--approve" || !args[1] || !isAbsolute(args[1]) || resolve(args[1]) !== args[1]) return null;
  const methods = ["--decision","--controller","--archive-code"];
  const values = flagValues(args.slice(2),[...migrationKeys,"--mode","--scope",...methods],false);
  if (!values) return null;
  const decision = values.get("--decision");
  if (decision && (!/^D[1-9][0-9]*$/.test(decision) || !Number.isSafeInteger(Number(decision.slice(1))))) return null;
  const controller = values.get("--controller"), archiveCode = values.get("--archive-code");
  if (!!controller !== !!archiveCode || (controller && decision)) return null;
  const method:ApprovalOptions = controller && archiveCode ? {agent:{controller,archiveCode}} : {decision};
  if (!values.has("--migration")) {
    return [...values.keys()].every(key=>methods.includes(key)) ? {file:args[1],...method} : null;
  }
  const scope = values.get("--scope");
  if (!scope || !isAbsolute(scope) || resolve(scope) !== scope) return null;
  const mode = values.get("--mode");
  if (mode !== "trial" && mode !== "apply") return null;
  const migration = migrationArgs(values,mode);
  return migration ? {file:args[1],...method,scope,migration} : null;
}
function peersEqual(a:EnrolledScope["peers"],b:EnrolledScope["peers"]):boolean {
  const sort = (v:EnrolledScope["peers"]) => [...v].sort((x,y)=>x.uuid.localeCompare(y.uuid));
  return isDeepStrictEqual(sort(a),sort(b));
}

function available(ports:DeployPorts,operation:DeployOperation) {
  if (ports.driverAvailable?.()===false) return false;
  if (operation==='compatible') return typeof ports.drive==='function';
  const io=ports.trial;
  if (operation==='migration' && !io?.apply) return false;
  return ports.migrationAvailable?.()!==false && !!io && [io.bindings,io.pipeline,io.retirementFiles].every(f=>typeof f==='function');
}
async function reportBlocked(root:string,run:string,phase:'status'|'resume',io:IO):Promise<boolean>{
  const reason=await blockedTrial(root,run);
  if(!reason)return false;
  io.out(`${JSON.stringify({version:3,run,phase,outcome:'blocked',reason,counts:{},newApprovalRequired:true,
    recovery:'Fix the reported issue and request a new approval.'})}\n`);
  return true;
}
async function migrationStatus(root:string,io:IO,phase:'status'|'resume',run:import('./fleet-migration').MigrationState):Promise<number> {
  const {outcome,revision,targets,spec:{run:id}}=run;
  const recoveryHold=readRecoveryHold(run);
  if(recoveryHold){
    io.out(`${JSON.stringify({version:3,run:id,phase,outcome:'blocked',revision,reason:recoveryHold,recovery:`spider roam deploy --resume ${id}`})}\n`);
    return 1;
  }
  const hold=join(run.directory,`apply-hold-${revision}.json`);
  if (run.spec.cut.mode==='apply' && outcome==='active' && lstatSync(hold,{throwIfNoEntry:false})) {
    const saved=strictFleetJson(privateBytes(hold,4096)) as {revision:number;specSha256:string;reason:string};
    if (saved.revision!==revision || saved.specSha256!==run.specSha256 || new ForwardOnly(Error(saved.reason)).reason!==saved.reason) throw Error('hold-invalid');
    io.out(`${JSON.stringify({version:3,run:id,phase,outcome:'blocked',revision,reason:saved.reason})}\n`);
    return 1;
  }
  const waiting=waitingForPlan(run);
  if(waiting){
    io.out(`${JSON.stringify({version:3,run:id,phase,outcome:'waiting-for-plan-decision',plan:waiting,revision,recovery:await planCommand(root,id)})}\n`);
    return 3;
  }
  const counts:Record<string,number>={};
  for(const t of targets)counts[t.next]=(counts[t.next]??0)+1;
  io.out(`${JSON.stringify({version:3,run:id,phase,outcome,revision,counts,...(outcome==='active'?{recovery:`spider roam deploy --resume ${id}`}:{})})}\n`);
  return outcome==='active'?3:outcome==='trial-complete'||outcome==='completed'?0:1;
}

export async function runDeploy(root:string,args:readonly string[],io:IO,ports:DeployPorts = {}):Promise<number> {
  if(args[0]==='--select-retire'){
    const prefixes:string[]=[],single:string[]=[];
    for (let i=1;i<args.length;i+=2) {
      if (args[i]==='--disposable-prefix') prefixes.push(args[i+1]);
      else single.push(args[i],args[i+1]);
    }
    let disposablePrefixes:string[];
    try {disposablePrefixes=normalizeDisposablePrefixes(prefixes);}
    catch {io.err('Invalid deploy arguments.\n');return 2;}
    const values=flagValues(single,['--protect','--out'],false);
    const protectFile=values?.get('--protect'),outDir=values?.get('--out');
    if(!protectFile || !outDir || ![protectFile,outDir].every(file=>isAbsolute(file) && resolve(file)===file && !/[\x00-\x1f\x7f]/.test(file))){
      io.err('Invalid deploy arguments.\n');return 2;
    }
    return runSelectRetire({root,protectFile,outDir,disposablePrefixes},io);
  }
  if (args[0]==='--approve-plan' && isMachineId(args[1])) {
    const flags=flagValues(args.slice(2),['--plan-sha256'],false);
    if (!flags) {io.err('Invalid deploy arguments.\n');return 2;}
    return approvePlan(root,args[1],io,flags.get('--plan-sha256'));
  }
  if (args.length === 2 && args[0] === "--status" && isMachineId(args[1])) {
    const id = args[1], dir = join(root,"roam","deploy","runs",id);
    let hasFleet:boolean;
    try {hasFleet = !!lstatSync(join(dir,"fleet.json"),{throwIfNoEntry:false});}
    catch {io.out(`${JSON.stringify({version:2,phase:"status",outcome:"blocked",reason:"unavailable",counts:{}})}\n`);return 1;}
    if (!hasFleet) {
      try {
        if(await reportBlocked(root,id,'status',io))return 1;
        await readRoute(root,id);
        const info = lstatSync(dir);
        if (!info.isDirectory() || info.isSymbolicLink() || info.uid !== process.getuid?.() || (info.mode & 0o7777) !== 0o700 || realpathSync(dir) !== dir) throw Error("unavailable");
        io.out(`${JSON.stringify({version:2,run:id,phase:"status",outcome:"active",reason:"pending",counts:{},recovery:`spider roam deploy --resume ${id}`})}\n`);
        return 3;
      } catch {io.out(`${JSON.stringify({version:2,phase:"status",outcome:"blocked",reason:"unavailable",counts:{}})}\n`); return 1;}
    }
    let inspected:Awaited<ReturnType<typeof readFleetRecordAny>>;
    try {
      inspected=await readFleetRecordAny(dir);
      if (inspected.run.spec.run!==id) throw Error('record-invalid');
      if (inspected.v===3) return await migrationStatus(root,io,'status',inspected.run);
    } catch {io.out(`${JSON.stringify({phase:'status',outcome:'blocked',reason:'record-invalid',counts:{}})}\n`);return 1;}
    const saved:{run?:FleetRun} = {};
    const output:string[] = [];
    const code = await fleetStatus(dir,{out:text=>output.push(text),err:text=>io.err(text)},async (path,spec) => {
      if (spec !== undefined) throw Error("record-invalid");
      const run = inspected.run;
      if (run.spec.run !== id) throw Error("record-invalid");
      saved.run = run; return run;
    });
    try {
      const held = saved.run?.outcome === "active" ? readHold(saved.run) : undefined;
      if (held) {
        const status:Record<string,unknown> = {...JSON.parse(output.join("")),outcome:"blocked",reason:held};
        const next = Array.isArray(status.next) ? status.next : [];
        while (next.length && Buffer.byteLength(`${JSON.stringify(status)}\n`) > 4096) {next.pop();status.truncated = true;}
        if (Buffer.byteLength(`${JSON.stringify(status)}\n`) > 4096) throw Error("status-too-large");
        io.out(`${JSON.stringify(status)}\n`);
        return 1;
      }
      io.out(output.join("")); return code;
    } catch {io.out(`${JSON.stringify({version:2,phase:"status",outcome:"blocked",reason:"evidence-conflict",counts:{}})}\n`);return 1;}
  }
  if (args.length === 4 && args[0] === "--own" && isMachineId(args[1]) && args[2] === "--root" &&
      isAbsolute(args[3]) && resolve(args[3]) === args[3]) {
    try {
      await (ports.bindOwner ?? bindOwner)(args[3],args[1]);
      const operation=await (ports.ownerOperation??ownerOperation)(args[3],args[1]);
      const trial=ports.trial;
      const ownerDrive=operation==='compatible'?ports.drive:trial && (operation==='trial'||trial.apply)?
        (dir:string)=>driveTrial(args[3],args[1],dir,trial,operation==='trial'?'trial':'apply'):undefined;
      if (!ownerDrive) throw Error('driver-unavailable');
      await (ports.ownDeploy ?? ownDeploy)(args[3],args[1],ownerDrive);
      return 0;
    } catch (error) { io.err(error instanceof Error && (brokerHold(error.message)||serviceHold(error.message))?`${error.message}\n`:"Deploy owner unavailable.\n"); return 1; }
  }
  if (args.length === 2 && args[0] === "--resume" && isMachineId(args[1])) {
    try {
      if(await reportBlocked(root,args[1],'resume',io))return 1;
      const operation=await (ports.ownerOperation??ownerOperation)(root,args[1]);
      if (!available(ports,operation)) throw Error('driver-unavailable');
      const result = await (ports.launchDeploy ?? launchDeploy)(root,{resume:args[1]});
      if(result.run!==args[1])throw Error('run-unavailable');
      const dir=join(root,'roam/deploy/runs',result.run);
      if(operation!=='compatible' && lstatSync(join(dir,'fleet.json'),{throwIfNoEntry:false})){
        const record=await readFleetRecordAny(dir);
        if(record.v!==3 || record.run.spec.run!==result.run || record.run.spec.cut.mode!==(operation==='trial'?'trial':'apply'))throw Error('record-invalid');
        return await migrationStatus(root,io,'resume',record.run);
      }
      io.out(`${JSON.stringify({run:result.run,outcome:operation!=='compatible'?'active':'pending',recovery:result.cli})}\n`);
      return 3;
    } catch (error) {
      io.err(error instanceof Error && error.message === "driver-unavailable" ? "Preflight driver unavailable.\n" : "Deploy resume unavailable.\n");
      return 1;
    }
  }
  if (args[0] === "--approve") {
    const request = approvalArgs(args);
    if (!request) {io.err("Invalid deploy arguments.\n"); return 2;}
    try {
      const {file,scope,...options} = request;
      if (options.migration && scope) saveCutInput(root,scope,options.migration);
      const approval = await (ports.approveRelease ?? approveRelease)(file,root,io,options);
      io.out(`${JSON.stringify({outcome:"approved",archiveSha256:approval.archiveSha256,attempt:approval.attempt})}\n`);
      return 0;
    } catch (error) {io.err(error instanceof Error && error.message==='new-trial-required'?'A new trial is required for this scope.\n':'Approval refused.\n');return 1;}
  }
  if (args[0] === "--release") {
    const request = startArgs(args);
    if (!request) {io.err("Invalid deploy arguments.\n"); return 2;}
    try {
      const checked=request.migration && await ports.checkLocal?.(request.file,request.migration);
      if (request.operation==='migration' && !ports.trial?.apply) throw Error('apply-bindings-missing');
      if (request.operation==='trial' && ports.migrationAvailable?.()===false) {
        await ports.prepareOwner?.(request.operation);
        throw Error('migration-unavailable');
      }
      if (!available(ports,request.operation)) throw Error('driver-unavailable');
      const current = await (ports.enrollment ?? enrolledScope)(root);
      const release = checked ?? await (ports.readRelease ?? readRelease)(request.file,root);
      const approval = await readApproval(root,release.archiveSha256);
      if (current.hub !== approval.hub || !peersEqual(current.peers,approval.peers)) throw Error("approval-scope-mismatch");
      const result = await useDeployApproval(root,approval,release,request.operation,current.cohort,async spent => {
        requireMigrationWindow(request.migration);
        return (ports.launchDeploy ?? launchDeploy)(root,{release,approval},spent);
      },request.migration,async () => {
        await (ports.cacheInputs ?? cacheDeployInputs)(request.file,root,approval,undefined,request.operation);
        await ports.prepareOwner?.(request.operation);
        const route=request.operation!=='compatible'?enrollmentPolicy(root,approval.hub,retainedRunCut(root,approval)).machines[approval.hub].managers[0].route:undefined;
        await (ports.checkLaunch??checkLaunch)(root,{release,approval},route);
      },current.enrollment);
      io.out(`${JSON.stringify({run:result.run,outcome:"pending",recovery:result.cli})}\n`);
      return 3;
    } catch (error) {
      const message = error instanceof Error ? error.message : "";
      io.err(error instanceof MacSwitchHold || /^unsupported-restarter:[a-z]+:[A-Za-z0-9_.@:-]{1,255}$/.test(message)?`${message}\n`:message==='apply-bindings-missing'?'Apply bindings missing.\n':message==='new-trial-required'?'A new trial is required for this scope.\n':['trial-scope-invalid','trial-policy-invalid','trial-quiesce-budget','trial-admission-unavailable','trial-hub-identity-unverified','trial-launch-unavailable','trial-launch-stale','trial-launch-reserved','trial-launch-unauthenticated','trial-launch-owner','trial-launch-holder','trial-launch-environment','trial-launch-unspent','trial-shim-missing','trial-loader-provider-missing','trial-inert-shim-missing','trial-inert-shim-invalid','trial-restarters-missing','trial-site-bindings-missing','active-run-exists','route-unavailable'].includes(message) ? `${message}\n` : message === "driver-unavailable" ? "Preflight driver unavailable.\n" :
        message === "migration-unavailable" ? "Migration provider unavailable.\n" : "Deployment refused.\n");
      return 1;
    }
  }
  io.err("Invalid deploy arguments.\n");
  return 2;
}
