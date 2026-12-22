import { helperPins } from "./deploy-helper-fixture";
import { expect, test } from "vitest";
import { workerPins, type Entry, type FleetRun, type FleetSpec, type TargetState } from "../fleet-record";
import { fixtureBuild } from "./deploy-fakes";
import { trialBarrier, type Child, type TrialBinding, type TrialJournal, type TrialProof, type TrialRun, type TrialState } from "../deploy-migration-record";

const hash = (n:number) => n.toString(16).padStart(64,"0");
const id = (n:number) => `00000000-0000-4000-8000-${n.toString(16).padStart(12,"0")}`;
const machines = Array.from({length:8},(_,i) => id(i+1));
const runId = id(100);
const worker = hash(999);
const cut:TrialState["cut"] = {id:"ledger-v15",mode:"trial",attempt:id(101),approval:hash(1),scope:hash(2),release:hash(3),old:Object.fromEntries(machines.map((m,i) => [m,hash(i+10)])),helperManifestSha256:'a'.repeat(64),helper:helperPins(machines,hash(4)),policy:hash(5),window:{start:0,end:50000},environment:"isolated"};
const state = ():TrialState => ({cut,firstApply:null,permits:[],plan:null,restored:[]});

function baseRun():TrialRun {
  const spec:FleetSpec = {version:2,run:runId,hub:machines[0]!,readyAt:0,archiveSha256:hash(40),releaseSha256:hash(3),schema:14,runtime:"node",...workerPins(runId,Object.fromEntries(machines.map(machine => [machine,worker]))),build:fixtureBuild,drainBudgetMs:120000,machines,homes:machines.map((machine,i) => ({sessionId:id(200+i),machine,epoch:1,owner:{pid:100+i,birth:"birth"},role:"ordinary",build:"v14"})),rosterSha256:hash(41),scopeSha256:hash(42),authoritySha256:hash(43),settings:Object.fromEntries(machines.map(m => [m,hash(44)]))};
  const targets:TargetState[] = machines.map(target => ({target,history:[],next:"preflight"}));
  const trial:TrialJournal = {events:[],version:3,run:runId,cut,workers:Object.fromEntries(machines.map(m => [m,worker])),generations:Object.fromEntries(machines.map(m => [m,7])),bindings:[],proofs:[],planned:[],children:[]};
  const run:FleetRun = {directory:"/synthetic/run",spec,specSha256:hash(45),revision:0,deadline:50000,lastAt:0,targets,next:targets.map(t => t.next),outcome:"active",sleepMs:0,unknownMs:0};
  return {...run,trial};
}

function addPhase(run:TrialRun,step:"preflight"|"stage"|"pause",busy = false):void {
  const bindings:TrialBinding[] = [...run.trial.bindings];
  for (const [i,t] of run.targets.entries()) {
    const revision = ++run.revision;
    const action = hash(1000+revision), intent = {target:t.target,action,step};
    const failed = busy && i === 7;
    const entry:Entry = {intent,intentAt:revision*10,revision,ordinal:t.history.length,nonce:id(1000+revision),result:failed ? {...intent,kind:"failed",reason:"busy"} : {...intent,kind:"success",digest:hash(2000+revision)},resultAt:revision*10+1};
    t.history = [...t.history,entry];
    bindings.push({action,parent:runId,worker,generation:7});
  }
  run.trial.bindings = bindings;
}

function addRoot(run:TrialRun,target:string,step:"preflight"|"stage"|"pause"|"stop"|"prepare"|"restore",session?:string):Entry {
  const t = run.targets.find(row => row.target === target)!;
  const revision = ++run.revision, action = hash(1000+revision);
  const intent = {target,action,step,...(session ? {session} : {})};
  const entry = {intent,intentAt:revision*10,revision,ordinal:t.history.length,nonce:id(1000+revision),result:step === "prepare" ? null : {...intent,kind:"success",digest:hash(2000+revision)},...(step === "prepare" ? {} : {resultAt:revision*10+1})} as unknown as Entry;
  t.history = [...t.history,entry];
  run.trial.bindings = [...run.trial.bindings,{action,parent:runId,worker,generation:7}];
  return entry;
}
function proof(run:TrialRun,kind:TrialProof["kind"],target:string,action:string,at:number):TrialProof {
  const revision = ++run.revision;
  at = Math.max(at,revision*10);
  const pin = {machine:target,ref:{artifact:{name:`${kind}.json`,sha256:hash(3000+at),bytes:7},from:{run:runId,action,slot:"act"}}};
  const observation = {artifact:{name:"observation.json",sha256:hash(4000+at),bytes:8},from:{run:runId,action,slot:`observe-${at.toString(16).padStart(32,"0")}`}};
  const p:TrialProof = {revision,kind,pin,observation,observedAt:at,expiresAt:5000,worker,generation:7};
  run.trial.proofs = [...run.trial.proofs,p];
  return p;
}
function permits(run:TrialRun,s:TrialState):void {
  s.permits = run.targets.map(t => {
    const e = t.history.find(e => e.intent.step === "pause")!;
    return proof(run,"permit",t.target,e.intent.action,e.resultAt!+1).pin;
  });
  run.trial.events = [...run.trial.events,...s.permits.map(pin => {const revision = ++run.revision; return {kind:"permit" as const,pin,revision,at:revision*10};})];
}
function stopped(run:TrialRun):void {
  for (const [i,target] of machines.entries()) {
    const e = addRoot(run,target,"stop",id(200+i));
    proof(run,"cold",target,e.intent.action,e.resultAt!+1);
  }
}


test("recovers a pending recorded plan only with a settled preceding history", () => {
  const run=baseRun(), s=state();
  addPhase(run,"preflight"); addPhase(run,"stage"); addPhase(run,"pause"); permits(run,s); stopped(run);
  const parent=addRoot(run,machines[0]!,"prepare");
  const prev:Child={parent:parent.intent.action,step:"prepare",verb:"db:collect",target:machines[0]!,ordinal:7,inputsSha256:hash(700)};
  const plan:Child={parent:parent.intent.action,step:"prepare",verb:"db:plan",target:machines[0]!,ordinal:8,inputsSha256:hash(701)};
  const previousRevision=++run.revision;
  const prior={action:hash(702),child:prev,revision:previousRevision,intentAt:previousRevision*10,worker,generation:7,
    result:{kind:"success" as const,at:previousRevision*10+1,observation:null}};
  const planRevision=++run.revision;
  const pending={action:hash(703),child:plan,revision:planRevision,intentAt:planRevision*10,worker,generation:7,result:null};
  run.trial.planned=[prev,plan]; run.trial.children=[prior,pending];
  const before=JSON.stringify(run);
  expect(trialBarrier(s,run,1000)).toBe("recover");
  expect(JSON.stringify(run)).toBe(before);
  for (const kind of ["failed","unknown","unpublished"] as const) {
    run.trial.children=[{...prior,result:{...prior.result,kind}},pending];
    const saved=JSON.stringify(run);
    expect(trialBarrier(s,run,1000),kind).toBe("hold");
    expect(JSON.stringify(run)).toBe(saved);
  }
  run.trial.children=[prior,{...pending,result:{kind:"success",at:planRevision*10+1,observation:null}}];
  expect(trialBarrier(s,run,1000)).toBe("hold"); // A result without a recorded plan proof is not a plan.
  run.trial.children=[prior,pending];
  run.trial.proofs=run.trial.proofs.filter(p=>p.kind!=="cold" || p.pin.machine!==machines[7]);
  expect(trialBarrier(s,run,1000)).toBe("hold");
});
