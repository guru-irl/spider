import { isDeepStrictEqual } from "node:util";
import { closeSync, constants, fsyncSync, linkSync, lstatSync, openSync, readdirSync, realpathSync, unlinkSync, writeFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";
import { withProcessLock } from "@spider/herdr/sessions/registry";
import { isMachineId } from "./machine-id";
import { fleetStatus } from "./fleet-status";
import { bindOwner, launchDeploy, ownDeploy, readRoute } from "./deploy-owner";
import { buildLines, openRun, reasons, transition, workerFor, type FleetRun, type FleetSpec, type Reason } from "./fleet-record";
import { advance, foldReceipt, pinnedRequest, type AdvancePorts, type PreconditionSource } from "./fleet-step";
import { privateBytes, privateDirectory } from "./fleet-observe";
import { settle, type SettleContext } from "./deploy-action";
import type { DeployRoute } from "./deploy-route";
import { readApproval, readRelease, type Approval, type Release } from "./deploy-release";
import { readLocalRoamIdentity } from "./local-identity";
import { loadHerdrConfig } from "./host-config";
import { dispatchPeers } from "./peer-policy";
import { readPeerRevocation } from "./revocation";
import { approveRelease, cacheDeployInputs, requireMigrationWindow, useDeployApproval, type DeployOperation, type MigrationApproval } from "./deploy-approve";
import { canonicalJson, encodeRequest, parseRequest, strictFleetJson, type IO, type Request } from "./deploy-wire";

export type EnrolledScope = {hub:string;peers:readonly {uuid:string;core:string}[];cohort:readonly string[]};
export type DeployPorts = {
  bindOwner?:typeof bindOwner;
  ownDeploy?:typeof ownDeploy;
  drive?:(dir:string)=>Promise<void>;
  readRelease?:typeof readRelease;
  enrollment?:(root:string)=>Promise<EnrolledScope>;
  launchDeploy?:typeof launchDeploy;
  migrationAvailable?:()=>boolean;
  driverAvailable?:()=>boolean;
  approveRelease?:(tgz:string,root:string,io:IO,options:{decision?:string;migration?:MigrationApproval})=>Promise<Approval>;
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
  const config = readLocalRoamIdentity(root);
  if (!config.enabled || config.role !== "hub" || config.machineId !== config.hubMachineId ||
      dispatchPeers(config).length !== config.peers.length || config.peers.some(peer => readPeerRevocation(root,peer.machineId))) throw Error("scope-unavailable");
  const herdr = loadHerdrConfig(root);
  const local = herdr.machines.filter(machine => machine.globalRoot === root).map(machine => String(machine.name));
  const hubAlias = config.intercom.machineAlias ?? (local.length === 1 ? local[0] : null);
  if (!hubAlias) throw Error("scope-unavailable");
  const peers = config.peers.map(peer=>({uuid:peer.machineId,core:peer.core}));
  const cohort = [hubAlias,...config.peers.map(peer=>peer.alias)].sort();
  if (new Set(cohort.map(alias=>alias.toLowerCase())).size !== cohort.length) throw Error("scope-unavailable");
  return {hub:config.machineId,peers,cohort};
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
function approvalArgs(args:readonly string[]):{file:string;decision?:string;migration?:MigrationApproval}|null {
  if (args[0] !== "--approve" || !args[1] || !isAbsolute(args[1]) || resolve(args[1]) !== args[1]) return null;
  const values = flagValues(args.slice(2),[...migrationKeys,"--mode","--decision"],false);
  if (!values) return null;
  const decision = values.get("--decision");
  if (decision && (!/^D[1-9][0-9]*$/.test(decision) || !Number.isSafeInteger(Number(decision.slice(1))))) return null;
  if (!values.has("--migration")) return [...values.keys()].every(key=>key === "--decision") ? {file:args[1],decision} : null;
  const mode = values.get("--mode");
  if (mode !== "trial" && mode !== "apply") return null;
  const migration = migrationArgs(values,mode);
  return migration ? {file:args[1],decision,migration} : null;
}
function peersEqual(a:EnrolledScope["peers"],b:EnrolledScope["peers"]):boolean {
  const sort = (v:EnrolledScope["peers"]) => [...v].sort((x,y)=>x.uuid.localeCompare(y.uuid));
  return isDeepStrictEqual(sort(a),sort(b));
}

export async function runDeploy(root:string,args:readonly string[],io:IO,ports:DeployPorts = {}):Promise<number> {
  if (args.length === 2 && args[0] === "--status" && isMachineId(args[1])) {
    const id = args[1], dir = join(root,"roam","deploy","runs",id);
    let hasFleet:boolean;
    try {hasFleet = !!lstatSync(join(dir,"fleet.json"),{throwIfNoEntry:false});}
    catch {io.out(`${JSON.stringify({version:2,phase:"status",outcome:"blocked",reason:"unavailable",counts:{}})}\n`);return 1;}
    if (!hasFleet) {
      try {
        await readRoute(root,id);
        const info = lstatSync(dir);
        if (!info.isDirectory() || info.isSymbolicLink() || info.uid !== process.getuid?.() || (info.mode & 0o7777) !== 0o700 || realpathSync(dir) !== dir) throw Error("unavailable");
        io.out(`${JSON.stringify({version:2,run:id,phase:"status",outcome:"active",reason:"pending",counts:{},recovery:`spider roam deploy --resume ${id}`})}\n`);
        return 3;
      } catch {io.out(`${JSON.stringify({version:2,phase:"status",outcome:"blocked",reason:"unavailable",counts:{}})}\n`); return 1;}
    }
    const saved:{run?:FleetRun} = {};
    const output:string[] = [];
    const code = await fleetStatus(dir,{out:text=>output.push(text),err:text=>io.err(text)},async (path,spec) => {
      if (spec !== undefined) throw Error("record-invalid");
      const run = await openRun(path);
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
      await (ports.ownDeploy ?? ownDeploy)(args[3],args[1],ports.drive ?? drive);
      return 0;
    } catch { io.err("Deploy owner unavailable.\n"); return 1; }
  }
  if (args.length === 2 && args[0] === "--resume" && isMachineId(args[1])) {
    try {
      if (!ports.driverAvailable?.()) throw Error("driver-unavailable");
      const result = await (ports.launchDeploy ?? launchDeploy)(root,{resume:args[1]});
      io.out(`${JSON.stringify({run:result.run,outcome:"pending",recovery:result.cli})}\n`);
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
      const approval = await (ports.approveRelease ?? approveRelease)(request.file,root,io,
        {decision:request.decision,...(request.migration ? {migration:request.migration} : {})});
      io.out(`${JSON.stringify({outcome:"approved",archiveSha256:approval.archiveSha256,attempt:approval.attempt})}\n`);
      return 0;
    } catch {io.err("Approval refused.\n"); return 1;}
  }
  if (args[0] === "--release") {
    const request = startArgs(args);
    if (!request) {io.err("Invalid deploy arguments.\n"); return 2;}
    try {
      if (request.operation !== "compatible" && !ports.migrationAvailable?.()) throw Error("migration-unavailable");
      if (!ports.driverAvailable?.()) throw Error("driver-unavailable");
      const current = await (ports.enrollment ?? enrolledScope)(root);
      const release = await (ports.readRelease ?? readRelease)(request.file,root);
      const approval = await readApproval(root,release.archiveSha256);
      if (current.hub !== approval.hub || !peersEqual(current.peers,approval.peers)) throw Error("approval-scope-mismatch");
      const result = await useDeployApproval(root,approval,release,request.operation,current.cohort,async () => {
        await (ports.cacheInputs ?? cacheDeployInputs)(request.file,root,approval);
        requireMigrationWindow(request.migration);
        return (ports.launchDeploy ?? launchDeploy)(root,{release,approval});
      },request.migration);
      io.out(`${JSON.stringify({run:result.run,outcome:"pending",recovery:result.cli})}\n`);
      return 3;
    } catch (error) {
      const message = error instanceof Error ? error.message : "";
      io.err(message === "driver-unavailable" ? "Preflight driver unavailable.\n" :
        message === "migration-unavailable" ? "Migration provider unavailable.\n" : "Deployment refused.\n");
      return 1;
    }
  }
  io.err("Invalid deploy arguments.\n");
  return 2;
}
