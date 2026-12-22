import {PlanDecisionPending} from './deploy-ledger-intent';
import {createHash} from 'node:crypto';
import {lstatSync} from 'node:fs';
import {dirname,isAbsolute,join,resolve} from 'node:path';
import {spawnSync} from 'node:child_process';
import {controllingTerminal} from './deploy-approve';
import {ownerOperation,readSpentRun,requireSavedOperator} from './deploy-owner';
import {createCutDecision,encodePlanAnswer,fileCutDecisionPorts,openPlanDecision,parseCutRequest,type CutBinding} from './deploy-cut-decision';
import type {RetainedCut} from './deploy-cut-approval';
import {privateBytes,privateDirectory} from './fleet-observe';
import {readFleetRecordAny,recordIO,type FleetRun} from './fleet-record';
import {requireApplyState,type MigrationSpec,type MigrationState} from './fleet-migration';
import {artifactPath,canonicalJson,type IO,type Site} from './deploy-wire';
import {readRecoveryHold} from './deploy-recovery-hold';
import {retainedEvidence} from './deploy-hub-evidence';
import {readBound} from './deploy-ledger-receipts';
import type {LedgerPlan} from './deploy-ledger-plan';
import type {Ref} from './deploy-migration';

const hash=(v:Buffer)=>createHash('sha256').update(v).digest('hex');
const digest=(v:unknown)=>hash(Buffer.from(canonicalJson(v)));
function check(ok:unknown):asserts ok {if (!ok) throw Error('apply-decision-unverified');}
export function decisionFiles(state:MigrationState):{site:Site;at:Ref['from'];request:string;answer:string;used:string} {
  requireApplyState(state);
  const {directory,spec}=state,runDir=dirname(directory),root=dirname(dirname(dirname(runDir)));
  const site:Site={root,machine:spec.hub,role:'hub',agentDir:root,runDir};
  const parent=state.roots.find(r=>r.intent.step==='convert');
  check(parent && directory===join(root,'roam/deploy/runs',spec.run));
  const at={run:spec.run,action:parent.intent.action,slot:'act'};
  const path=(name:string)=>artifactPath(site,at.run,at.action,at.slot,name);
  return {site,at,request:path('cut-request.json'),answer:path('cut-answer.json'),used:path('cut-used.json')};
}
export function waitingForPlan(state:MigrationState):string|undefined {
  if (state.spec.cut.mode!=='apply' || state.firstApply || !state.roots.some(r=>r.intent.step==='convert')) return;
  const files=decisionFiles(state);
  if (!lstatSync(files.request,{throwIfNoEntry:false}) || lstatSync(files.answer,{throwIfNoEntry:false})) return;
  const {binding}=parseCutRequest(privateBytes(files.request,1048576));
  check(binding.run===state.spec.run && binding.revision===state.revision && binding.approval===state.spec.cut.approval);
  return binding.plan;
}
async function current(directory:string) {
  const record=await readFleetRecordAny(directory);
  check(record.v===3 && record.run.outcome==='active');
  requireApplyState(record.run);
  return record.run;
}
/** Plan confirmation can straddle an owner restart. Do not look up the current
 * approval for the archive: it need not be the one this journal spent. */
export async function spentApply(root:string,spec:MigrationSpec):Promise<RetainedCut>{
  const {approval,spent,retained}=await readSpentRun(root,spec.run);
  check(approval.hub===spec.hub && spec.cutPin.attempt===spec.run && spent.operation==='migration' && spec.cut.mode==='apply' && spent.approvalSha256===spec.cut.approval &&
    spent.archiveSha256===spec.archiveSha256 && spent.releaseSha256===spec.releaseSha256 && spent.cutSha256===spec.cutPin.sha256 &&
    digest(retained.cut)===digest(spec.cut) && digest(retained.scope.cohort.map(m=>m.id).sort())===digest([...spec.machines].sort()));
  return retained;
}
async function binding(state:MigrationState):Promise<CutBinding> {
  const {spec,progress}=state,{cut}=spec,{site,at}=decisionFiles(state);
  check(progress.plan && !state.firstApply && !state.pendingInputs.length && state.children.every(c=>c.result?.outcome==='success'));
  const {scope,context}=await spentApply(site.root,spec);
  const scopeDocument={...context,machines:scope.cohort.map(row=>({...row,build:cut.old[row.id]})),helper:cut.helper,helperManifestSha256:cut.helperManifestSha256,
    policy:cut.policy,release:cut.release,environment:cut.environment};
  const evidence=retainedEvidence(spec,site);
  const plan=readBound(progress.plan.ref,evidence.read(progress.plan)) as LedgerPlan;
  const repeat=state.children.find(c=>c.parent===at.action && c.verb==='db:repeat' && c.target===spec.hub && c.sample===1)?.result;
  check(repeat?.outcome==='success' && plan.release===cut.release && plan.cohort===`ledger-${spec.run}`);
  const repeated=readBound(repeat.pin.ref,evidence.read(repeat.pin)) as LedgerPlan;
  check(repeated.confirm===plan.confirm && digest(repeated.backups)===digest(plan.backups) && repeated.scopeSha256===plan.scopeSha256 &&
    repeated.manifest.sha256===plan.manifest.sha256 && repeated.plan.sha256===plan.plan.sha256 && repeated.release===plan.release);
  for (const target of spec.machines) {
    const sample=state.children.find(c=>c.parent===at.action && c.target===target && c.verb==='db:preflight')?.result;
    check(sample?.outcome==='success');
    const data=readBound(sample.pin.ref,evidence.read(sample.pin)) as {machine:string;planDigest:string;releaseDigest:string};
    check(data.machine===target && data.planDigest===plan.confirm && data.releaseDigest===cut.release);
  }
  return {run:spec.run,revision:state.revision,mode:'apply',stage:'repeated',scopeDocument,scope:digest(scopeDocument),
    approval:cut.approval,sites:spec.machines,cohort:plan.cohort,release:cut.release,plan:plan.confirm,windowStart:cut.window.start,
    expires:cut.window.end,repeat:digest(repeat.pin),backup:digest(plan.backups),holds:0,firstApply:null,committed:null};
}
export async function approvePlan(root:string,run:string,io:IO,planSha256?:string):Promise<number> {
  if (planSha256!==undefined) {
    try {
      const files=await resolvePlan(root,run,'cli');
      const decision=await openPlanDecision(files,Date.now);
      check(decision.binding.plan===planSha256);
      await decision.save('approve');
      return 0;
    } catch {io.err('Plan approval was not recorded.\n');return 1;}
  }
  if (!controllingTerminal()) {io.err('An independent terminal is required.\n');return 1;}
  await requireSavedOperator(root,run);
  const screen=join(root,'roam/deploy/runs',run,'operator/dist/herdr/deploy-cut-screen.mjs');
  const result=spawnSync(process.execPath,[screen,root,run],{stdio:'inherit'});
  return result.status===0?0:1;
}
export async function resolveScreen(root:string,run:string):Promise<{request:string;answer:string;current():Promise<CutBinding>}> {
  return resolvePlan(root,run,'screen');
}
async function resolvePlan(root:string,run:string,entry:'cli'|'screen') {
  check(isAbsolute(root) && resolve(root)===root);
  const directory=join(root,'roam/deploy/runs',run);
  await requireSavedOperator(root,run,entry);
  check(await ownerOperation(root,run)==='migration');
  const {request,answer,used}=decisionFiles(await current(directory));
  return {request,answer,current:async()=>{
    const state=await current(directory);
    check(waitingForPlan(state) && !readRecoveryHold(state) && !lstatSync(used,{throwIfNoEntry:false}) &&
      !lstatSync(join(directory,`apply-hold-${state.revision}.json`),{throwIfNoEntry:false}));
    return binding(state);
  }};
}
export function verifyAnswer(state:MigrationState,plan:string,request:Buffer,raw:Buffer,used:Buffer):void {
  requireApplyState(state);
  const {binding:b,challenge}=parseCutRequest(request),{spec}=state;
  check(b.run===spec.run && b.revision<=state.revision && b.plan===plan && b.approval===spec.cut.approval &&
    b.release===spec.cut.release && b.expires===spec.cut.window.end && b.windowStart===spec.cut.window.start &&
    digest(b.sites)===digest(spec.machines) && raw.equals(encodePlanAnswer(request,'approve')));
  const marker={version:1,challenge,requestSha256:hash(request),answerSha256:hash(raw)};
  check(used.equals(Buffer.from(canonicalJson(marker))));
  if (state.applyIntent) check(state.applyIntent.answer.artifact.sha256===hash(raw) && state.applyIntent.answer.artifact.bytes===raw.length);
}
export function verifyDecision(state:MigrationState,plan:string,answer?:Ref):Ref {
  const files=decisionFiles(state),request=privateBytes(files.request,1048576),raw=privateBytes(files.answer,65536);
  verifyAnswer(state,plan,request,raw,privateBytes(files.used,4096));
  const ref={from:files.at,artifact:{name:'cut-answer.json',bytes:raw.length,sha256:hash(raw)}};
  check(!answer || digest(answer)===digest(ref));
  return ref;
}
export async function confirmPlan(run:FleetRun,plan:string):Promise<Ref> {
  const state=await current(run.directory),files=decisionFiles(state);
  check(state.specSha256===run.specSha256 && state.revision===run.revision && !state.firstApply);
  privateDirectory(dirname(dirname(files.request)));privateDirectory(dirname(files.request));
  const decision=createCutDecision(fileCutDecisionPorts({...files,now:Date.now,
    current:async()=>binding(await current(run.directory)),locked:(r,work)=>recordIO.locked(r.directory,work)}));
  if (!lstatSync(files.request,{throwIfNoEntry:false})) await decision.requestCut(run,plan);
  if (!lstatSync(files.answer,{throwIfNoEntry:false})) throw new PlanDecisionPending();
  if (!lstatSync(files.used,{throwIfNoEntry:false})) await decision.confirmCut(run,plan);
  return verifyDecision(state,plan);
}
