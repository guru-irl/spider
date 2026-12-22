import {failedLaunchPath,readSpent,requireLaunchable,spentApproval,spentDigest,type SpentApproval} from './deploy-spent';
import {checkLaunchCoverage} from './deploy-terminal-record';
import {checkLoaderCapabilities,loaderProofFor} from './deploy-loader-capability';
import {inertTemplatePath} from './deploy-legacy-shim';
import {verifySyncHelpers} from './deploy-sync-helpers';
import {parseDeployPolicy} from './deploy-ledger-policy';
import { readTrialEvidence, trialCertificate } from "./deploy-ledger-trial";
import { retainedEvidence } from "./deploy-hub-evidence";
import type { Ref } from "./deploy-migration";
import { bindCut, checkCutForLaunch, describeCutScope, readCut, readRetainedCut, retainCut,
  type CutPin, type RetireScope, type Scope, type RetainedCut } from "./deploy-cut-approval";

import { openProjectReadOnly, type Db } from "@spider/db-core";
import { execFileSync } from "node:child_process";
import { createInterface } from "node:readline/promises";
import { dirname } from "node:path";
import { resolveDecisionProject } from "../../host/src/decisions/project";
import type { EnrolledScope } from "./deploy-cli";
import { createHash, randomUUID } from "node:crypto";
import { closeSync, constants, fstatSync, fsyncSync, linkSync, lstatSync, openSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { isAbsolute, join, resolve } from "node:path";
import { withProcessLock } from "@spider/herdr/sessions/registry";
import { inspectArchive, readBounded, validateManifestEntries, manifestInventorySha256 } from "../../../scripts/release/deploy-manifest.mjs";
import { readPlatforms } from "./deploy-stage";
import { privateBytes, privateDirectory, publishEvidence } from "./fleet-observe";
import { parseReleaseManifest, readApproval, type Approval, type Release } from "./deploy-release";
import { blockedTrial, ownerStartupTimeoutMs, readRoute, unclaimedLaunch } from "./deploy-owner";
import { readFleetRecordAny, type CompatibleSpec, type FleetRun } from "./fleet-record";
import type { MigrationSpec, MigrationState } from "./fleet-migration";
import { canonicalJson, strictFleetJson, type IO } from "./deploy-wire";
import { isMachineId } from "./machine-id";
import { isSessionId } from "./session-id";
import { retirementCountsEligible } from "./deploy-retirement-inputs";

export type DeployOperation = "trial"|"compatible"|"migration";
export type MigrationApproval = {scopeSha256:string;contextSha256:string;environment:"isolated"|"live";
  window:{start:number;end:number};mode:"trial"|"apply"};
type DecisionCounts = RetireScope["counts"] & Pick<RetireScope,"disposablePrefixes">;
export type DecisionScope = {archivePrefix:string;releaseSha256:string;operation:DeployOperation;cohort:readonly string[];migration?:MigrationApproval;retire?:Readonly<Record<string,DecisionCounts>>};
export type DecisionUse = {session:string;number:number;revision:number;answerSeq:number};
export type MigrationApprovalBinding = {approval:Approval;release:string;operation:"trial"|"migration";scope:string;context:string;
  environment:"isolated"|"live";window:{start:number;end:number};mode:"trial"|"apply";used:boolean};
// Keep the launch record unchanged: the approval source belongs with the decision in the attempt binding.
function approvalBinding(bytes:Buffer) {
  const binding = strictFleetJson(bytes) as {version:unknown;approval:unknown;releaseSha256:unknown;operation:unknown;cohort:unknown;
    migration:unknown;decision:unknown;approvedBy?:unknown};
  const keys = ["approval","cohort","decision","migration","operation","releaseSha256","version"];
  if (binding?.approvedBy === "agent" && binding.decision === null) keys.push("approvedBy");
  if (!binding || binding.version !== 1 || Object.keys(binding).sort().join() !== keys.sort().join())
    throw Error("approval-scope-mismatch");
  return binding;
}
export async function withMigrationApproval<T>(root:string,approval:Approval,work:(binding:MigrationApprovalBinding)=>Promise<T>):Promise<T> {
  const base = join(root,"roam","deploy");
  if (!isMachineId(approval.attempt)) throw Error("approval-invalid");
  return withProcessLock(base,"approval",async () => {
    const saved = await readApproval(root,approval.archiveSha256);
    if (canonicalJson(saved) !== canonicalJson(approval)) throw Error("approval-changed");
    const file = join(base,"approval-bindings",`${approval.attempt}.json`), bytes = privateBytes(file,1048576);
    const binding = approvalBinding(bytes);
    if (!bytes.equals(Buffer.from(canonicalJson(binding))) || canonicalJson(binding.approval) !== canonicalJson(approval) ||
        typeof binding.releaseSha256 !== "string" || !/^[a-f0-9]{64}$/.test(binding.releaseSha256) ||
        (binding.operation !== "trial" && binding.operation !== "migration") || !Array.isArray(binding.cohort)) throw Error("approval-scope-mismatch");
    const migration = migrationScope(binding.operation,binding.migration as MigrationApproval);
    if (!migration) throw Error("approval-scope-mismatch");
    decisionApprovalText({archivePrefix:approval.archiveSha256.slice(0,12),releaseSha256:binding.releaseSha256,
      operation:binding.operation,cohort:binding.cohort as string[],migration});
    const marker = join(base,"approval-attempts",`${approval.attempt}.json`), exists = !!lstatSync(marker,{throwIfNoEntry:false});
    const used = exists ? privateBytes(marker,4096) : null;
    if (used && !used.equals(Buffer.from(canonicalJson({version:1,attempt:approval.attempt,archiveSha256:approval.archiveSha256})))) {
      const retained=retainedRunCut(root,approval),spent=readSpent(root,approval,retained);
      if(spent.operation!==binding.operation || spent.releaseSha256!==binding.releaseSha256 || spent.aliasesSha256!==spentDigest(binding.cohort))
        throw Error("approval-invalid");
    }
    const result = await work({approval:structuredClone(approval),release:binding.releaseSha256,operation:binding.operation,
      scope:migration.scopeSha256,context:migration.contextSha256,environment:migration.environment,window:structuredClone(migration.window),mode:migration.mode,used:exists});
    if (!privateBytes(file,bytes.length).equals(bytes) || (!!lstatSync(marker,{throwIfNoEntry:false})) !== exists ||
        used && !privateBytes(marker,used.length).equals(used)) throw Error("approval-changed");
    return result;
  });
}

function migrationScope(operation:DeployOperation,value:MigrationApproval|undefined):MigrationApproval|null {
  if (operation === "compatible") {if (value !== undefined) throw Error("migration-scope-invalid");return null;}
  if (!value || Object.keys(value).sort().join() !== "contextSha256,environment,mode,scopeSha256,window" ||
      !/^[0-9a-f]{64}$/.test(value.scopeSha256) || !/^[0-9a-f]{64}$/.test(value.contextSha256) ||
      !["isolated","live"].includes(value.environment) || value.mode !== (operation === "trial" ? "trial" : "apply") ||
      !value.window || Object.keys(value.window).sort().join() !== "end,start" || !Number.isSafeInteger(value.window.start) ||
      !Number.isSafeInteger(value.window.end) || value.window.start < 0 || value.window.start >= value.window.end) throw Error("migration-scope-invalid");
  return structuredClone(value);
}
function retirementText(sites:DecisionScope["retire"]):string {
  if (!sites || !Object.keys(sites).length) return "";
  const lines=Object.keys(sites).sort().map(id=>{
    const counts=sites[id];
    const base=`${id}: absent ${counts.absent}, stub ${counts.stub}, legacy ${counts.legacy}, stale binding ${counts.staleBinding}, orphan binding ${counts.orphanBinding}`;
    if (counts.disposable===undefined) return base;
    const c=counts.content, tables=Object.entries(counts.tables).sort(([a],[b])=>a<b?-1:1).map(([name,n])=>`${name} ${n}`);
    return `${base}, disposable ${counts.disposable} under ${canonicalJson(counts.disposablePrefixes)} (${tables.join(", ")}), `+
      `stores ${c.stores}, open todos ${c.openTodos}, all todos ${c.todos}, decisions ${c.decisions}, runs ${c.runs}, sessions ${c.sessions}`;
  });
  return ` Catalog retirement: ${lines.join("; ")}. The trial does not undo retirement.`;
}
export function decisionApprovalText(scope:DecisionScope):string {
  const aliases = [...scope.cohort];
  if (!/^[a-f0-9]{12}$/.test(scope.archivePrefix) || !/^[a-f0-9]{64}$/.test(scope.releaseSha256) ||
      !["trial","compatible","migration"].includes(scope.operation) || aliases.length !== 8 ||
      aliases.some(alias => !/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(alias)) ||
      new Set(aliases.map(alias => alias.toLowerCase())).size !== aliases.length) throw Error("decision-scope-invalid");
  aliases.sort();
  const migration = migrationScope(scope.operation,scope.migration);
  const base = `Approve ${scope.operation} release ${scope.releaseSha256} archive ${scope.archivePrefix} cohort ${aliases.join(",")}`;
  return migration ? `${base} ledger-v15 mode ${migration.mode} scope ${migration.scopeSha256} context ${migration.contextSha256} environment ${migration.environment} window ${migration.window.start}-${migration.window.end}.${retirementText(scope.retire)}` : `${base}.`;
}

/** Read only the chosen option from the named session; other options cannot grant authority. */
export function readDeployDecision(db:Pick<Db,"prepare">,session:string,id:string,scope:DecisionScope):DecisionUse {
  if (!isSessionId(session) || !/^D[1-9][0-9]*$/.test(id) || !Number.isSafeInteger(Number(id.slice(1)))) throw Error("decision-invalid");
  const number = Number(id.slice(1));
  const row = db.prepare("SELECT state, revision, answer_seq, answered_at, options_json, answer_json FROM decisions WHERE session_id=? AND number=?")
    .get(session,number) as {state:unknown;revision:unknown;answer_seq:unknown;answered_at:unknown;options_json:unknown;answer_json:unknown}|undefined;
  if (!row || row.state !== "answered" || !Number.isSafeInteger(row.revision) || (row.revision as number) < 1 ||
      !Number.isSafeInteger(row.answer_seq) || (row.answer_seq as number) < 1 || !Number.isSafeInteger(row.answered_at) ||
      typeof row.options_json !== "string" || typeof row.answer_json !== "string" || Buffer.byteLength(row.options_json) > 65536 || Buffer.byteLength(row.answer_json) > 4096) throw Error("decision-invalid");
  let options:unknown, answer:unknown;
  try { options = strictFleetJson(Buffer.from(row.options_json)); answer = strictFleetJson(Buffer.from(row.answer_json)); }
  catch { throw Error("decision-invalid"); }
  if (!answer || typeof answer !== "object" || Array.isArray(answer) || Object.keys(answer).sort().join() !== "kind,labels" ||
      (answer as {kind:unknown}).kind !== "options" || !Array.isArray((answer as {labels:unknown}).labels) ||
      (answer as {labels:unknown[]}).labels.length !== 1 || (answer as {labels:unknown[]}).labels[0] !== "Approve" || !Array.isArray(options)) throw Error("decision-invalid");
  const selected = options.filter(option => option && typeof option === "object" && !Array.isArray(option) && option.label === "Approve");
  if (selected.length !== 1 || selected[0].effect !== decisionApprovalText(scope)) throw Error("decision-scope-mismatch");
  return {session,number,revision:row.revision as number,answerSeq:row.answer_seq as number};
}

export type ApprovalInput = {archiveSha256:string;releaseSha256:string;manifestSha256:string;platformsSha256:string;
  hub:string;peers:readonly {uuid:string;core:string}[];controller:string;cohort:readonly string[];operation:DeployOperation;
  enrollment?:EnrolledScope["enrollment"];migration?:MigrationApproval;decision?:DecisionUse & {project:string};approvedBy?:"agent"};
export type ApprovalFleetRecord = {v:2;spec:CompatibleSpec;outcome:FleetRun["outcome"]} | {v:3;spec:MigrationSpec;outcome:MigrationState["outcome"]};
export type ReadFleetRecordAny = (directory:string)=>Promise<ApprovalFleetRecord>;
const approvalRecord:ReadFleetRecordAny=async directory=>{
  const record=await readFleetRecordAny(directory);
  if (record.v===3) return {v:3,spec:record.run.spec,outcome:record.run.outcome};
  if (record.run.spec.version!==2) throw Error("record-invalid");
  return {v:2,spec:record.run.spec,outcome:record.run.outcome};
};
export async function saveDeployApproval(root:string,input:ApprovalInput,attempt:()=>string = randomUUID,
  ports:{readFleetRecordAny?:ReadFleetRecordAny} = {}):Promise<Approval> {
  if (!isAbsolute(root) || resolve(root) !== root || ![input.archiveSha256,input.releaseSha256,input.manifestSha256,input.platformsSha256].every(x=>/^[a-f0-9]{64}$/.test(x)) ||
      !isMachineId(input.hub) || !isSessionId(input.controller) || !Array.isArray(input.peers) || input.peers.length + 1 !== input.cohort.length ||
      input.peers.some(p=>!isMachineId(p.uuid) || p.uuid === input.hub || !/^[A-Za-z0-9][A-Za-z0-9_.:-]{0,255}$/.test(p.core)) ||
      new Set(input.peers.map(p=>p.uuid)).size !== input.peers.length) throw Error("approval-invalid");
  const migration = migrationScope(input.operation,input.migration);
  decisionApprovalText({archivePrefix:input.archiveSha256.slice(0,12),releaseSha256:input.releaseSha256,operation:input.operation,cohort:input.cohort,migration:input.migration});
  if (input.approvedBy !== undefined && (input.approvedBy !== "agent" || input.decision)) throw Error("approval-invalid");
  if (input.decision && (!isSessionId(input.decision.session) || !Number.isSafeInteger(input.decision.number) || input.decision.number < 1 ||
      !Number.isSafeInteger(input.decision.revision) || input.decision.revision < 1 || !Number.isSafeInteger(input.decision.answerSeq) || input.decision.answerSeq < 1 ||
      typeof input.decision.project !== "string" || !input.decision.project || input.decision.project.length > 4096 || /[\u0000-\u001f\u007f]/.test(input.decision.project))) throw Error("decision-invalid");
  for (const dir of [join(root,"roam"),join(root,"roam","deploy")]) privateDirectory(dir);
  const base = join(root,"roam","deploy");
  return withProcessLock(base,"approval",async () => {
    for (const name of ["approvals","approval-bindings","approval-decisions","approval-attempts","approval-archive"]) privateDirectory(join(base,name));
    const id = attempt(); if (!isMachineId(id)) throw Error("approval-attempt-invalid");
    const binding = join(base,"approval-bindings",`${id}.json`), approvalPath = join(base,"approvals",`${input.archiveSha256}.json`);
    if (lstatSync(binding,{throwIfNoEntry:false}) || lstatSync(join(base,"approval-attempts",`${id}.json`),{throwIfNoEntry:false})) throw Error("approval-attempt-used");
    const decisionPath = input.decision ? join(base,"approval-decisions",`${createHash("sha256").update(canonicalJson({project:input.decision.project,session:input.decision.session,number:input.decision.number})).digest("hex")}.json`) : null;
    if (decisionPath && lstatSync(decisionPath,{throwIfNoEntry:false})) throw Error("decision-used");
    if (input.operation==="migration" && !lstatSync(approvalPath,{throwIfNoEntry:false})) throw Error("new-trial-required");
    if (lstatSync(approvalPath,{throwIfNoEntry:false})) {
      await withProcessLock(base,"claim",async () => retireApproval(root,input.archiveSha256,input.operation,migration,ports.readFleetRecordAny ?? approvalRecord,{...input,attempt:id}));
    }
    const approval:Approval = {version:1,attempt:id,archiveSha256:input.archiveSha256,manifestSha256:input.manifestSha256,
      platformsSha256:input.platformsSha256,hub:input.hub,peers:input.peers.map(p=>({...p})),controller:input.controller};
    const scope = {version:1,approval,releaseSha256:input.releaseSha256,operation:input.operation,cohort:[...input.cohort].sort(),migration,decision:input.decision ?? null,
      ...(input.approvedBy ? {approvedBy:input.approvedBy} : {})};
    if (input.enrollment) {
      const file = join(base,"approval-bindings",`${id}.enrollment.json`);
      publishEvidence(file,Buffer.from(canonicalJson({approval,enrollment:input.enrollment})));
    }
    publishEvidence(binding,Buffer.from(canonicalJson(scope)));
    if (decisionPath) publishEvidence(decisionPath,Buffer.from(canonicalJson({version:1,attempt:id})));
    publishEvidence(approvalPath,Buffer.from(canonicalJson(approval)));
    return readApproval(root,input.archiveSha256);
  });
}
function repairApprovalLink(base:string,sha:string):void {
  const file = join(base,"approvals",`${sha}.json`), before = lstatSync(file);
  if (before.nlink === 1) return;
  if (!before.isFile() || before.nlink !== 2 || before.uid !== process.getuid?.() || (before.mode & 0o7777) !== 0o600 || before.size > 1048576) throw Error("approval-invalid");
  const fd = openSync(file,constants.O_RDONLY|constants.O_NOFOLLOW|constants.O_NONBLOCK);
  let attempt:string;
  try {
    const opened = fstatSync(fd), bytes = readFileSync(fd), after = fstatSync(fd), current = lstatSync(file);
    if (opened.dev !== before.dev || opened.ino !== before.ino || opened.nlink !== 2 || bytes.length !== before.size ||
        after.dev !== before.dev || after.ino !== before.ino || after.ctimeMs !== before.ctimeMs || current.dev !== before.dev || current.ino !== before.ino) throw Error("approval-invalid");
    const value = strictFleetJson(bytes) as {attempt?:unknown;archiveSha256?:unknown};
    if (!value || !isMachineId(value.attempt) || value.archiveSha256 !== sha) throw Error("approval-invalid");
    attempt = value.attempt;
  } finally {closeSync(fd);}
  const duplicate = join(base,"approval-archive",`${attempt}.json`), linked = lstatSync(duplicate);
  if (!linked.isFile() || linked.dev !== before.dev || linked.ino !== before.ino || linked.nlink !== 2) throw Error("approval-invalid");
  unlinkSync(duplicate);
  const directory = openSync(join(base,"approval-archive"),constants.O_RDONLY|constants.O_DIRECTORY|constants.O_NOFOLLOW);
  try {fsyncSync(directory);} finally {closeSync(directory);}
  const final = lstatSync(file);
  if (final.dev !== before.dev || final.ino !== before.ino || final.nlink !== 1) throw Error("approval-invalid");
}
const launchFailures=new Set(['route-unavailable','owner-unverified','approval-window']);
function terminalLaunch(spent:SpentApproval,reason:string):Buffer {
  if(!launchFailures.has(reason))throw Error('approval-active');
  return Buffer.from(canonicalJson({version:1,outcome:'launch-failed',attempt:spent.attempt,spentSha256:spentDigest(spent),reason}));
}
// The approval lock is held throughout launch. Take claim second, just as
// approval retirement does, so a competing reservation cannot slip through.
async function recordFailedLaunch(root:string,approval:Approval,spent:SpentApproval,error:unknown):Promise<void>{
  if(!(error instanceof Error) || !launchFailures.has(error.message))return;
  await withProcessLock(join(root,'roam/deploy'),'claim',async()=>{
    const current=readSpent(root,approval,retainedRunCut(root,approval));
    if(spentDigest(current)!==spentDigest(spent))throw Error('approval-changed');
    if(await unclaimedLaunch(root,approval.attempt))
      publishEvidence(failedLaunchPath(root,approval.attempt),terminalLaunch(spent,error.message));
  });
}

async function retireApproval(root:string,sha:string,operation:DeployOperation,migration:MigrationApproval|null,readFleetRecordAny:ReadFleetRecordAny,next:ApprovalInput & {attempt:string}):Promise<void> {
  const base = join(root,"roam","deploy");
  repairApprovalLink(base,sha);
  const approval = await readApproval(root,sha);
  const used = strictFleetJson(privateBytes(join(base,"approval-attempts",`${approval.attempt}.json`),4096)) as Record<string,unknown>;
  if (!used || (used.version !== 1 && used.version !== 2) || used.attempt !== approval.attempt || used.archiveSha256 !== sha) throw Error("approval-active");
  const failed=failedLaunchPath(root,approval.attempt);
  const spent=used.version===2?readSpent(root,approval,retainedRunCut(root,approval)):null;
  if(lstatSync(failed,{throwIfNoEntry:false})){
    const bytes=privateBytes(failed,4096),{reason}=strictFleetJson(bytes) as {reason:string};
    if(!spent || !bytes.equals(terminalLaunch(spent,reason)) || next.attempt===spent.attempt ||
        next.releaseSha256!==spent.releaseSha256 || next.manifestSha256!==approval.manifestSha256 ||
        next.platformsSha256!==approval.platformsSha256 || !await unclaimedLaunch(root,approval.attempt))throw Error('approval-active');
    if(operation==='migration'){
      if(spent.operation!=='migration')throw Error('new-trial-required');
      await retainTrialForApply(root,approval,migration,next,'retry');
    }
  }else{
    const active = strictFleetJson(privateBytes(join(base,"active.json"),1048576)) as {run:string;input:{release:Release;approval:Approval}};
    if (!active || !isMachineId(active.run)) throw Error("approval-active");
    await readRoute(root,active.run);
    if (canonicalJson(active.input.approval) !== canonicalJson(approval)) throw Error("approval-active");
    const rejected=operation==='trial' && migration?.mode==='trial' && active.run===approval.attempt &&
      await blockedTrial(root,active.run,approval);
    if (!rejected) {
      const run = await readFleetRecordAny(join(base,"runs",active.run)), release = active.input.release;
      const terminal=run.v===2 ? run.spec.version===2 && ["completed","restored","cancelled"].includes(run.outcome) :
        run.v===3 && run.spec.version===3 && ((run.outcome==="trial-complete" && operation==="migration" && migration?.mode==="apply") ||
          (run.outcome==="trial-restored" && operation==="trial" && migration?.mode==="trial")) &&
          run.spec.cut.mode==="trial" && run.spec.cut.attempt===approval.attempt && run.spec.cutPin.attempt===approval.attempt &&
          active.run===approval.attempt && run.spec.cut.release===release.releaseSha256;
      const machines = new Set([approval.hub,...approval.peers.map(peer=>peer.uuid)]);
      if (!terminal || run.spec.run !== active.run || run.spec.hub !== approval.hub ||
          run.spec.archiveSha256 !== sha || run.spec.releaseSha256 !== release.releaseSha256 || run.spec.readyAt !== release.readyAt ||
          run.spec.schema !== release.schema || run.spec.build.join("\n") !== release.build || run.spec.machines.length !== machines.size ||
          run.spec.machines.some(machine=>!machines.has(machine))) throw Error("approval-active");
      if(operation==='migration'){
        if(run.v!==3 || next.releaseSha256!==release.releaseSha256)throw Error('new-trial-required');
        await retainTrialForApply(root,approval,migration,next,'trial');
      }
    }
  }
  const source = join(base,"approvals",`${sha}.json`), target = join(base,"approval-archive",`${approval.attempt}.json`);
  linkSync(source,target);
  unlinkSync(source);
  for (const dir of [join(base,"approval-archive"),join(base,"approvals")]) {
    const fd = openSync(dir,constants.O_RDONLY|constants.O_DIRECTORY|constants.O_NOFOLLOW);
    try {fsyncSync(fd);} finally {closeSync(fd);}
  }
}

async function retainTrialForApply(root:string,approval:Approval,migration:MigrationApproval|null,
    next:ApprovalInput & {attempt:string},source:'trial'|'retry'):Promise<void> {
  try {
    const {trial,ref}=source==='trial'?await qualifyingTrial(root,approval):
      await applyTrial(root,approval).then(trial=>({trial,ref:trial.receipt}));
    if(!migration || next.releaseSha256!==trial.cut.release || next.manifestSha256!==approval.manifestSha256 ||
        next.platformsSha256!==approval.platformsSha256 || next.hub!==approval.hub || next.controller!==approval.controller ||
        canonicalJson(next.peers)!==canonicalJson(approval.peers))throw Error('trial-mismatch');
    const requested=describeCutScope(checkedScope(privateBytes(scopeFile(root,migration),1048576),migration),migration.window);
    if(trial.cut.environment!==migration.environment || trial.cut.window.end>migration.window.start ||
        canonicalJson({...trial.scope,window:migration.window})!==canonicalJson(requested.scope) ||
        canonicalJson(trial.context)!==canonicalJson(requested.context))throw Error('scope-changed');
    publishEvidence(join(root,'roam/deploy/cuts',`${next.attempt}.trial.json`),Buffer.from(canonicalJson({ref,scope:trial.scope,requested:requested.scope})));
  }catch{throw Error('new-trial-required');}
}

async function qualifyingTrial(root:string,approval:Approval) {
  const runDir=join(root,"roam/deploy/runs"),run=approval.attempt;
  const saved=await readFleetRecordAny(join(runDir,run));
  if (saved.v!==3 || saved.run.outcome!=="trial-complete") throw Error("new-trial-required");
  const state=saved.run,{spec}=state;
  const trial=readRetainedCut(root,approval,spec.cutPin,run,spec.cut);
  const evidence=retainedEvidence(spec,{root,agentDir:root,runDir,machine:approval.hub,role:"hub"});
  let ref:Ref|undefined;
  for (const machine of spec.machines) {
    const restored=state.events.filter(e=>e.kind==="restored" && e.pin.machine===machine);
    const event=restored[0];
    if (restored.length!==1 || event.kind!=="restored") throw Error("trial-restore-missing");
    const row=strictFleetJson(evidence.read(event.pin)) as {receipt:Ref};
    if (!row.receipt || ref && canonicalJson(ref)!==canonicalJson(row.receipt)) throw Error("trial-restore-conflict");
    ref=row.receipt;
  }
  if (!ref) throw Error("trial-receipt-missing");
  trialCertificate(root,approval,state,ref);
  return {trial,ref};
}

export async function applyTrial(root:string,approval:Approval):Promise<import('./deploy-cut-approval').TrialEvidence> {
  const base=join(root,"roam/deploy"),apply=retainedRunCut(root,approval);
  const claim=strictFleetJson(privateBytes(join(base,"cuts",`${approval.attempt}.trial.json`),1048576)) as {ref:Ref};
  const attempt=claim.ref.from.run;
  if (!isMachineId(attempt)) throw Error("new-trial-required");
  const original={...approval,attempt};
  if (!privateBytes(join(base,"approval-archive",`${attempt}.json`),1048576).equals(Buffer.from(canonicalJson(original)))) throw Error("new-trial-required");
  const {trial,ref}=await qualifyingTrial(root,original);
  if (canonicalJson(ref)!==canonicalJson(claim.ref)) throw Error("new-trial-required");
  return readTrialEvidence(root,approval,apply.cut,async()=>({trial,apply}));
}

const LAUNCH_WINDOW_MARGIN_MS = ownerStartupTimeoutMs + 45_000;
export function requireMigrationWindow(value:MigrationApproval|undefined,now:number = Date.now()):void {
  if (value && (!Number.isSafeInteger(now) || now < value.window.start || now >= value.window.end)) throw Error("approval-window");
}
function scopeFile(root:string,migration:MigrationApproval):string {
  if (!/^[a-f0-9]{64}$/.test(migration.scopeSha256)) throw Error("approval-invalid");
  return join(root,"roam/deploy/cut-inputs",`${migration.scopeSha256}.json`);
}
function checkedScope(bytes:Buffer,migration:MigrationApproval):Scope {
  const input = strictFleetJson(bytes) as Scope;
  const described = describeCutScope(input,migration.window);
  if (described.scopeSha256 !== migration.scopeSha256 || described.contextSha256 !== migration.contextSha256 ||
      described.environment !== migration.environment) throw Error("approval-scope-mismatch");
  retirementCounts(input);
  return input;
}
/** Read-only comparison before enrollment. The approval lock repeats this at launch. */
export function approvedScopeInput(root:string,migration:MigrationApproval):Scope {
  return checkedScope(privateBytes(scopeFile(root,migration),1048576),migration);
}
function retirementCounts(input:Scope):DecisionScope["retire"] {
  if (!input.retire) return undefined;
  const sites:Record<string,DecisionCounts>={};
  for (const [id,row] of Object.entries(input.retire)) {
    if (!row || !retirementCountsEligible(row.counts)) throw Error("retirement-orphans-unreviewed");
    sites[id]=row.disposablePrefixes ? {...row.counts,disposablePrefixes:row.disposablePrefixes} : row.counts;
  }
  return sites;
}
export function saveCutInput(root:string,file:string,migration:MigrationApproval):void {
  const bytes = privateBytes(file,1048576);
  checkedScope(bytes,migration);
  const dest = scopeFile(root,migration);
  for (const dir of [join(root,"roam"),join(root,"roam/deploy"),dirname(dest)]) privateDirectory(dir);
  try { publishEvidence(dest,bytes); }
  catch (error) { if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error; }
  if (!privateBytes(dest,1048576).equals(bytes)) throw Error("approval-scope-mismatch");
}

// Called only while holding the approval lock. bindCut takes the claim lock second.
async function prepareCut(root:string,a:Approval,release:Release,migration:MigrationApproval):Promise<CutPin> {
  const base = join(root,"roam/deploy"), run = a.attempt, dir = join(base,"runs",run);
  const input = approvedScopeInput(root,migration);
  if (input.release !== release.releaseSha256 || input.successor !== null) throw Error("migration-unavailable");
  const claim = join(base,"cut-claims",`${run}.json`);
  const pin = lstatSync(claim,{throwIfNoEntry:false}) ? (strictFleetJson(privateBytes(claim,4096)) as {pin:CutPin}).pin :
    await bindCut(root,a,input,migration.window,migration.mode,{
      async withApproval(path,approval,work) {
        if (path !== root || canonicalJson(approval) !== canonicalJson(a) || lstatSync(join(base,"approval-attempts",`${run}.json`),{throwIfNoEntry:false})) throw Error("approval-changed");
        return work({approval,release:release.releaseSha256,operation:migration.mode==="trial"?"trial":"migration",scope:migration.scopeSha256,
          context:migration.contextSha256,environment:migration.environment,used:false});
      },
      async checkSuccessor(){throw Error("successor-unavailable");},
    });
  const cut = await readCut(root,a,pin);
  privateDirectory(join(base,"runs")); privateDirectory(dir);
  if (!lstatSync(join(dir,"cut.json"),{throwIfNoEntry:false})) await retainCut(root,a,pin,run);
  const saved = readRetainedCut(root,a,pin,run,cut);
  const described = describeCutScope(input,migration.window);
  if (cut.mode !== migration.mode || cut.environment !== migration.environment || cut.scope !== migration.scopeSha256 ||
      canonicalJson(saved.context) !== canonicalJson(described.context) || canonicalJson(saved.scope) !== canonicalJson(described.scope)) throw Error("approval-scope-mismatch");
  const receipt = join(dir,"cut-pin.json"), bytes = Buffer.from(canonicalJson({pin,cut}));
  if (!lstatSync(receipt,{throwIfNoEntry:false})) publishEvidence(receipt,bytes);
  if (!privateBytes(receipt,1048576).equals(bytes)) throw Error("approval-changed");
  return pin;
}

export function retainedRunCut(root:string,a:Approval):RetainedCut {
  const bytes = privateBytes(join(root,"roam/deploy/runs",a.attempt,"cut-pin.json"),1048576);
  const {pin,cut} = strictFleetJson(bytes) as {pin:CutPin;cut:RetainedCut["cut"]};
  return readRetainedCut(root,a,pin,a.attempt,cut);
}

export async function useDeployApproval<T>(root:string,approval:Approval,release:Release,
  operation:DeployOperation,cohort:readonly string[],launch:(spentSha256?:string)=>Promise<T>,migration?:MigrationApproval,cache?:()=>Promise<void>,enrollment?:EnrolledScope["enrollment"]):Promise<T> {
  const allowed = migrationScope(operation,migration);
  requireMigrationWindow(migration);
  const base = join(root,"roam","deploy");
  if (!isMachineId(approval.attempt)) throw Error("approval-invalid");
  return withProcessLock(base,"approval",async () => {
    const saved = await readApproval(root,approval.archiveSha256);
    if (canonicalJson(saved) !== canonicalJson(approval)) throw Error("approval-changed");
    const bytes = privateBytes(join(base,"approval-bindings",`${approval.attempt}.json`),1048576);
    const binding = approvalBinding(bytes);
    if (canonicalJson(binding.approval) !== canonicalJson(approval) || binding.releaseSha256 !== release.releaseSha256 ||
        release.archiveSha256 !== approval.archiveSha256 || binding.operation !== operation || canonicalJson(binding.migration) !== canonicalJson(allowed) ||
        canonicalJson(binding.cohort) !== canonicalJson([...cohort].sort())) throw Error("approval-scope-mismatch");
    decisionApprovalText({archivePrefix:approval.archiveSha256.slice(0,12),releaseSha256:release.releaseSha256,operation,cohort,migration});
    requireMigrationWindow(migration);
    const used = join(base,"approval-attempts",`${approval.attempt}.json`);
    if (lstatSync(used,{throwIfNoEntry:false})) throw Error("approval-consumed");
    requireLaunchable(root,approval.attempt);
    const roster = join(base,"approval-bindings",`${approval.attempt}.enrollment.json`);
    if (enrollment || lstatSync(roster,{throwIfNoEntry:false})) {
      if (!enrollment || !privateBytes(roster,1048576).equals(Buffer.from(canonicalJson({approval,enrollment})))) throw Error("approval-scope-mismatch");
    }
    if (operation==="migration" && !cache) throw Error("migration-unavailable");
    const pin = cache && allowed ? await prepareCut(root,approval,release,allowed) : undefined;
    if (pin && enrollment) {
      const {scope} = retainedRunCut(root,approval);
      if (scope.cohort.length!==enrollment.length || !scope.cohort.every(m=>enrollment.some(e=>m.id===e.id && m.core===e.core))) throw Error("approval-scope-mismatch");
    }
    if (operation==="migration") await applyTrial(root,approval);
    await cache?.();
    requireMigrationWindow(migration);
    if (canonicalJson(await readApproval(root,release.archiveSha256)) !== canonicalJson(approval) ||
        !privateBytes(join(base,"approval-bindings",`${approval.attempt}.json`),1048576).equals(bytes)) throw Error("approval-changed");
    if(enrollment && !privateBytes(roster,1048576).equals(Buffer.from(canonicalJson({approval,enrollment}))))throw Error("approval-changed");
    const retained=pin && retainedRunCut(root,approval);
    const spent=retained && spentApproval(approval,retained,spentDigest(binding.cohort),spentDigest(enrollment??null));
    const marker = Buffer.from(canonicalJson(spent??{version:1,attempt:approval.attempt,archiveSha256:approval.archiveSha256}));
    requireMigrationWindow(migration,Date.now()+LAUNCH_WINDOW_MARGIN_MS);
    publishEvidence(used,marker);
    try{
      if (pin) await checkCutForLaunch(root,approval,pin,{
        now:Date.now,
        async assertConsumed(path,a,cut){
          if (!privateBytes(used,4096).equals(marker) || canonicalJson(retainedRunCut(path,a).cut) !== canonicalJson(cut)) throw Error("approval-changed");
        },
        trial:applyTrial,
        async checkSuccessor(){throw Error("successor-unavailable");},
      });
      return await launch(spent && spentDigest(spent));
    }catch(error){
      if(spent)await recordFailedLaunch(root,approval,spent,error);
      throw error;
    }
  });
}
export type ReleaseCandidate = {release:Release;manifestSha256:string;platformsSha256:string};
export async function readReleaseCandidate(tgz:string,root:string,reader:typeof readPlatforms = readPlatforms):Promise<ReleaseCandidate> {
  const sha = (bytes:Buffer) => createHash("sha256").update(bytes).digest("hex");
  const manifestBytes = readBounded(`${tgz}.deploy.json`,4*1048576), platformBytes = readBounded(`${tgz}.deploy.platforms.json`,4*1048576);
  const release = parseReleaseManifest(manifestBytes);
  const manifest = strictFleetJson(manifestBytes) as Record<string,unknown>;
  const archive = readBounded(tgz,256*1024*1024), parsed = inspectArchive(archive);
  validateManifestEntries(parsed.files, manifest.entries);
  for (const key of ["archiveSha256","releaseSha256","build","pi","lockSha256"] as const)
    if (manifest[key] !== parsed[key]) throw Error("manifest-mismatch");
  const first = strictFleetJson(readBounded(join(root,"roam","deploy","releases",`${parsed.archiveSha256}.json`),4096)) as Record<string,unknown>;
  if (!first || Object.keys(first).sort().join() !== "archiveSha256,entriesSha256,readyAt,version" || first.version !== 1 ||
      first.archiveSha256 !== parsed.archiveSha256 || first.readyAt !== manifest.readyAt ||
      first.entriesSha256 !== manifestInventorySha256(manifest.entries)) throw Error("readiness-conflict");
  const index = await reader(tgz), manifestSha256 = sha(manifestBytes), platformsSha256 = sha(platformBytes);
  if (index.archiveSha256 !== parsed.archiveSha256 || index.manifestSha256 !== manifestSha256 || index.lockSha256 !== parsed.lockSha256 ||
      !readBounded(`${tgz}.deploy.platforms.json`,4*1048576).equals(platformBytes) ||
      !readBounded(`${tgz}.deploy.json`,4*1048576).equals(manifestBytes) || !readBounded(tgz,256*1024*1024).equals(archive)) throw Error("platforms-mismatch");
  return {release,manifestSha256,platformsSha256};
}
export type ApprovalPorts = {
  candidate?:(tgz:string,root:string)=>Promise<ReleaseCandidate>;
  enrollment?:(root:string)=>Promise<EnrolledScope>;
  decision?:(root:string,id:string,scope:DecisionScope)=>Promise<DecisionUse & {project:string}>;
  interactive?:(candidate:ReleaseCandidate,cohort:EnrolledScope,io:IO,migration?:MigrationApproval)=>Promise<{operation:DeployOperation;controller:string}>;
  readFleetRecordAny?:ReadFleetRecordAny;
};

export type ApprovalOptions = {migration?:MigrationApproval} & (
  {decision?:string;agent?:never} | {decision?:never;agent:{controller:string;archiveCode:string}}
);
function piSession():string|undefined {
  return process.env.PI_SPIDER_TOP_SESSION_ID || process.env.PI_SPIDER_SESSION_ID || process.env.PI_SESSION_ID;
}
async function decisionFromStore(_root:string,id:string,scope:DecisionScope):Promise<DecisionUse & {project:string}> {
  const session = piSession();
  if (!isSessionId(session)) throw Error("decision-session-unavailable");
  const project = resolveDecisionProject(process.cwd(),session);
  if (project.catalogUnavailable) throw Error("decision-unavailable");
  const db = openProjectReadOnly(project);
  if (!db) throw Error("decision-unavailable");
  try { return {...readDeployDecision(db,session,id,scope),project:project.projectKey}; }
  finally { db.close(); }
}

export function isAgentCommand(command:string):boolean {
  return /(?:^|[\s/])(?:pi|pi-coding-agent|spider-exec|spider-worker|spider-reviewer)(?=\/|\.m?js(?:\s|$)|\s|$)/i.test(command);
}
export function controllingTerminal():boolean {
  if (process.platform !== "darwin" || !process.stdin.isTTY || !process.stdout.isTTY ||
      Object.entries(process.env).some(([key,value])=>key.startsWith("PI_") && !!value) ||
      process.env.SPIDER_TOOL_NAME || process.env.SPIDER_EXEC) return false;
  const visited = new Set<number>(); let pid = process.ppid;
  try {
    while (pid > 1) {
      if (visited.has(pid) || visited.size >= 128) return false;
      visited.add(pid);
      const output = execFileSync("/bin/ps",["-p",String(pid),"-o","ppid=","-o","command="],
        {encoding:"utf8",env:{PATH:"/usr/bin:/bin",LANG:"C"},timeout:2000,maxBuffer:8192}).trim();
      const match = /^(\d+)\s+(.+)$/.exec(output);
      if (!match || isAgentCommand(match[2])) return false;
      pid = Number(match[1]);
    }
    return pid === 1;
  } catch {return false;}
}
async function interactiveApproval(candidate:ReleaseCandidate,scope:EnrolledScope,io:IO,migration?:MigrationApproval):Promise<{operation:DeployOperation;controller:string}> {
  if (!controllingTerminal()) throw Error("terminal-required");
  const {release,manifestSha256,platformsSha256} = candidate;
  const prompt = createInterface({input:process.stdin,output:process.stdout});
  try {
    io.out(`Release ${release.releaseSha256}\nArchive ${release.archiveSha256}\nManifest ${manifestSha256}\nPlatforms ${platformsSha256}\nCohort ${scope.cohort.join(", ")}\n`);
    const answer:DeployOperation = migration ? migration.mode === "trial" ? "trial" : "migration" : "compatible";
    if (migration) io.out(`Migration ledger-v15 mode ${migration.mode}\nScope ${migration.scopeSha256}\nContext ${migration.contextSha256}\nEnvironment ${migration.environment}\nWindow ${migration.window.start}-${migration.window.end}\n`);
    const controller = (await prompt.question("Controller session UUID: ")).trim();
    if (!isSessionId(controller)) throw Error("approval-cancelled");
    io.out(`Operation ${answer}; controller ${controller}; archive code ${release.archiveSha256.slice(0,12)}\n`);
    const code = (await prompt.question("Type the archive code to approve: ")).trim();
    if (code !== release.archiveSha256.slice(0,12)) throw Error("approval-cancelled");
    return {operation:answer,controller};
  } finally {prompt.close();}
}

export async function approveRelease(tgz:string,root:string,io:IO = {out:text=>process.stdout.write(text),err:text=>process.stderr.write(text)},
  options:ApprovalOptions & {ports?:ApprovalPorts} = {}):Promise<Approval> {
  if (!isAbsolute(tgz) || resolve(tgz) !== tgz || !isAbsolute(root) || resolve(root) !== root) throw Error("approval-invalid");
  if (options.agent && options.decision !== undefined) throw Error("approval-invalid");
  const ports = options.ports ?? {}, candidate = ports.candidate ?? readReleaseCandidate;
  const enrollment = ports.enrollment ?? (async (path:string)=>(await import("./deploy-cli")).enrolledScope(path));
  const first = await candidate(tgz,root), scope = await enrollment(root);
  const operation:DeployOperation = options.migration ? options.migration.mode === "trial" ? "trial" : "migration" : "compatible";
  migrationScope(operation,options.migration);
  const migration=options.migration, file=migration && scopeFile(root,migration);
  const retire=migration && file && lstatSync(file,{throwIfNoEntry:false}) ? retirementCounts(checkedScope(privateBytes(file,1048576),migration)) : undefined;
  let controller:string,decision:(DecisionUse & {project:string})|undefined;
  if (retire && options.decision === undefined) io.out(`${retirementText(retire).trim()}\n`);
  if (options.agent) {
    const session = piSession();
    controller = options.agent.controller;
    if (!isSessionId(controller) || (session && controller !== session) || options.agent.archiveCode !== first.release.archiveSha256.slice(0,12))
      throw Error("approval-cancelled");
  } else if (options.decision !== undefined) {
    const requested:DecisionScope = {archivePrefix:first.release.archiveSha256.slice(0,12),releaseSha256:first.release.releaseSha256,
      operation,cohort:scope.cohort,migration:options.migration,...(retire?{retire}:{})};
    try {decision = await (ports.decision ?? decisionFromStore)(root,options.decision,requested);}
    catch (error) {
      if (error instanceof Error && error.message === "decision-scope-mismatch")
        io.err(`Select an option named Approve with this exact effect:\n${decisionApprovalText(requested)}\n`);
      throw error;
    }
    controller = decision.session;
  } else {
    const chosen = await (ports.interactive ?? interactiveApproval)(first,scope,io,options.migration);
    if (chosen.operation !== operation) throw Error("approval-scope-mismatch");
    controller = chosen.controller;
  }
  const second = await candidate(tgz,root), current = await enrollment(root);
  if (canonicalJson(first) !== canonicalJson(second) || canonicalJson(scope) !== canonicalJson(current)) throw Error("approval-scope-changed");
  const {release,manifestSha256,platformsSha256} = first;
  return saveDeployApproval(root,{archiveSha256:release.archiveSha256,releaseSha256:release.releaseSha256,manifestSha256,platformsSha256,
    hub:scope.hub,peers:scope.peers,cohort:scope.cohort,enrollment:scope.enrollment,controller,operation,migration:options.migration,decision,
    approvedBy:options.agent ? "agent" : undefined},randomUUID,
    {readFleetRecordAny:ports.readFleetRecordAny});
}
export async function cacheDeployInputs(tgz:string,root:string,approval:Approval,reader:typeof readPlatforms = readPlatforms,operation:DeployOperation='compatible'):Promise<string> {
  if(operation!=='compatible'){
    const {cut,context}=retainedRunCut(root,approval);
    const members=[approval.hub,...approval.peers.map(p=>p.uuid)];
    const policyBytes=privateBytes(join(root,'roam/deploy/cut-inputs',`${cut.policy}.json`),65536);
    if(createHash('sha256').update(policyBytes).digest('hex')!==cut.policy)throw Error('sync-helper-policy');
    const policy=parseDeployPolicy(policyBytes);
    for(const id of members){
      const pin=cut.helper[id],section=policy.machines[id];
      if(!pin || !section || pin.arch!==section.arch || pin.platform!==section.platform || pin.nodePath!==section.nodePath)throw Error('sync-helper-policy');
    }
    const archive=readBounded(tgz,256*1024*1024);
    if(createHash('sha256').update(archive).digest('hex')!==approval.archiveSha256)throw Error('sync-helper');
    const {files}=inspectArchive(archive);
    const manifest=readBounded(`${tgz}.deploy.json`,4*1048576);
    checkLoaderCapabilities(members,policy,cut.mode,loaderProofFor,approval,manifest,files.get(inertTemplatePath));
    checkLaunchCoverage(policy,approval.hub,context);
    verifySyncHelpers(cut.helper,members,manifest,approval.manifestSha256,
      cut.helperManifestSha256,path=>{
        const bytes=files.get(path);if(!bytes)throw Error('sync-helper');return bytes;
      });
  }
  const sha = (bytes:Buffer) => createHash("sha256").update(bytes).digest("hex");
  const candidate = await readReleaseCandidate(tgz,root,reader), index = await reader(tgz);
  if (candidate.release.archiveSha256 !== approval.archiveSha256 || candidate.manifestSha256 !== approval.manifestSha256 ||
      candidate.platformsSha256 !== approval.platformsSha256) throw Error("approval-scope-mismatch");
  const base = join(root,"roam","deploy","releases");
  for (const dir of [join(root,"roam"),join(root,"roam","deploy"),base,join(base,approval.archiveSha256)]) privateDirectory(dir);
  const target = join(base,approval.archiveSha256,"package.tgz");
  function save(file:string,bytes:Buffer):void {
    if (lstatSync(file,{throwIfNoEntry:false})) {
      if (!readBounded(file,bytes.length).equals(bytes)) throw Error("release-conflict");
      return;
    }
    const temporary = `${file}.${randomUUID()}.new`;
    const fd = openSync(temporary,constants.O_WRONLY|constants.O_CREAT|constants.O_EXCL|constants.O_NOFOLLOW,0o600);
    try {writeFileSync(fd,bytes);fsyncSync(fd);} finally {closeSync(fd);}
    try {
      try {linkSync(temporary,file);} catch (error) {if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;}
    } finally {unlinkSync(temporary);}
    const parent = openSync(dirname(file),constants.O_RDONLY|constants.O_DIRECTORY|constants.O_NOFOLLOW);
    try {fsyncSync(parent);} finally {closeSync(parent);}
    if (!readBounded(file,bytes.length).equals(bytes)) throw Error("release-conflict");
  }
  save(target,readBounded(tgz,256*1024*1024));
  save(`${target}.deploy.json`,readBounded(`${tgz}.deploy.json`,4*1048576));
  save(`${target}.deploy.platforms.json`,readBounded(`${tgz}.deploy.platforms.json`,4*1048576));
  const seen = new Set<string>();
  for (const platform of index.platforms) {
    const id = `${platform.os}-${platform.arch}-${platform.abi}`;
    if (!/^(?:darwin|linux)-(?:arm64|x64)-[0-9]{2,3}$/.test(id) || seen.has(id)) throw Error("platforms-mismatch");
    seen.add(id);
    const bytes = readBounded(`${tgz}.${id}.deps`,256*1024*1024);
    if (bytes.length !== platform.bytes || sha(bytes) !== platform.sha256) throw Error("platforms-mismatch");
    save(`${target}.${id}.deps`,bytes);
  }
  if (canonicalJson(index) !== canonicalJson(await reader(target)) ||
      canonicalJson(candidate) !== canonicalJson(await readReleaseCandidate(tgz,root,reader))) throw Error("release-conflict");
  return target;
}
