import { piSessionId } from "./deploy-session-fixture";
import {helperPins} from './deploy-helper-fixture';
import { mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { describe, expect, test, vi } from "vitest";
import { openRun, workerPins } from "../fleet-record";
import { deployFakes, fixtureBuild } from "./deploy-fakes";
import type { Entry, FleetRun, FleetSpec, TargetState } from "../fleet-record";
import { allowChild, allowTrialChild, allowTrialStop, parseTrial, replayTrial, trialBarrier, type Child, type TrialBinding, type TrialJournal, type TrialProof, type TrialRun, type TrialState } from "../deploy-migration-record";

vi.mock("@spider/herdr/sessions/id-lock", () => ({localBootId:async () => "00000000-0000-4000-8000-000000000009"}));

const hash = (n:number) => n.toString(16).padStart(64,"0");
const id = (n:number) => `00000000-0000-4000-8000-${n.toString(16).padStart(12,"0")}`;
const machines = Array.from({length:8},(_,i) => id(i+1));
const runId = id(100);
const worker = hash(999);
const cut:TrialState["cut"] = {id:"ledger-v15",mode:"trial",attempt:id(101),approval:hash(1),scope:hash(2),release:hash(3),old:Object.fromEntries(machines.map((m,i) => [m,hash(i+10)])),helperManifestSha256:'a'.repeat(64),helper:helperPins(machines,hash(4)),policy:hash(5),window:{start:0,end:50000},environment:"isolated"};
const state = ():TrialState => ({cut,firstApply:null,permits:[],plan:null,restored:[]});

function baseRun():TrialRun {
  const spec:FleetSpec = {version:2,run:runId,hub:machines[0]!,readyAt:0,archiveSha256:hash(40),releaseSha256:hash(3),schema:14,runtime:"node",...workerPins(runId,Object.fromEntries(machines.map(machine => [machine,worker]))),build:fixtureBuild,drainBudgetMs:120000,machines,homes:machines.map((machine,i) => ({sessionId:piSessionId(200+i),machine,epoch:1,owner:{pid:100+i,birth:"birth"},role:"ordinary",build:"v14"})),rosterSha256:hash(41),scopeSha256:hash(42),authoritySha256:hash(43),settings:Object.fromEntries(machines.map(m => [m,hash(44)]))};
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
    const e = addRoot(run,target,"stop",piSessionId(200+i));
    proof(run,"cold",target,e.intent.action,e.resultAt!+1);
  }
}

const child:Child = {parent:hash(400),step:"prepare",verb:"db:inventory",target:machines[0]!,ordinal:0,inputsSha256:hash(401)};

describe("trial policy", () => {
  test("trial cannot be promoted even on reload", () => {
    const saved = JSON.parse(JSON.stringify(state()));
    expect(parseTrial(saved).cut.mode).toBe("trial");
    expect(() => parseTrial({...saved,cut:{...saved.cut,mode:"apply"}})).toThrow();
    expect(() => parseTrial({...saved,firstApply:hash(9)})).toThrow();
    expect(() => allowChild({...cut,mode:"apply"},{...child,step:"convert",verb:"db:apply"},[{...child,step:"convert",verb:"db:apply"}])).toThrow();
    const v2 = baseRun();
    const {trial:_,...legacy} = v2;
    expect(trialBarrier(state(),legacy,1000)).toBe("hold");
  });

  test("a busy hold is recoverable and requires no replacement on the unchanged peer",()=>{
    const run=baseRun(),s=state();
    addPhase(run,"preflight"); addPhase(run,"stage"); addPhase(run,"pause",true);
    const unchanged=run.targets[7]!.history.at(-1)!;
    unchanged.result={...unchanged.intent,kind:"hold",reason:"busy"};
    expect(trialBarrier(s,run,1000)).toBe("restore");
  });
  test("only changed peers must supply restore observations after a busy pause",()=>{
    const run=baseRun(),s=state();
    addPhase(run,"preflight"); addPhase(run,"stage"); addPhase(run,"pause",true);
    s.restored=machines.slice(0,7).map(target=>{
      const e=addRoot(run,target,"restore");
      return proof(run,"restored",target,e.intent.action,e.resultAt!+1).pin;
    });
    run.trial.events=s.restored.map(pin=>({kind:"restored" as const,pin,revision:++run.revision,at:run.revision*10}));
    expect(trialBarrier(s,run,1000)).toBe("restored");
  });
  test("one busy peer gives zero stop intents", () => {
    const run = baseRun(), clock = deployFakes().clock;
    addPhase(run,"preflight"); addPhase(run,"stage"); addPhase(run,"pause",true);
    const barrier = trialBarrier(state(),run,clock.now());
    const intents:string[] = [];
    if (barrier === "stop") intents.push(...machines);
    expect(barrier).toBe("restore");
    expect(intents).toEqual([]);
    for (const [i,machine] of machines.entries()) expect(() => allowTrialStop(state(),run,clock.now(),machine,piSessionId(200+i))).toThrow();
  });

  test("wrong parent holds before grant", () => {
    expect(() => allowChild(cut,child,[child])).not.toThrow();
    expect(() => allowChild(cut,{...child,parent:hash(402)},[child])).toThrow();
  });

  test("the fleet barriers advance only after fresh evidence for every peer", () => {
    const run = baseRun(), s = state();
    expect(trialBarrier(s,run,1000)).toBe("preflight");
    addPhase(run,"preflight");
    expect(trialBarrier(s,run,1000)).toBe("stage");
    addPhase(run,"stage");
    expect(trialBarrier(s,run,1000)).toBe("pause");
    addPhase(run,"pause");
    expect(trialBarrier(s,run,1000)).toBe("hold");
    permits(run,s);
    expect(trialBarrier(s,run,1000)).toBe("stop");
    expect(trialBarrier(s,run,5001)).not.toBe("stop");
    stopped(run);
    expect(trialBarrier(s,run,1000)).toBe("prepare");
  });

  test("a missing independent restore observation cannot yield restored", () => {
    const run = baseRun(), s = state();
    addPhase(run,"preflight"); addPhase(run,"stage"); addPhase(run,"pause"); permits(run,s); stopped(run);
    const parent = addRoot(run,machines[0]!,"prepare");
    const planChild:Child = {parent:parent.intent.action,step:"prepare",verb:"db:plan",target:machines[0]!,ordinal:0,inputsSha256:hash(700)};
    const planAction = hash(701), childRevision = ++run.revision, plannedAt = childRevision*10;
    run.trial.planned = [planChild];
    const planProof = proof(run,"plan",machines[0]!,planAction,plannedAt+1);
    run.trial.children = [{action:planAction,child:planChild,revision:childRevision,intentAt:plannedAt,worker,generation:7,result:{kind:"success",at:planProof.observedAt,observation:planProof.observation}}];
    s.plan = planProof.pin;
    run.trial.events = [...run.trial.events,{kind:"plan",pin:s.plan,revision:++run.revision,at:run.revision*10}];
    expect(trialBarrier(s,run,1000)).toBe("hold");
    parent.result = {...parent.intent,kind:"success",digest:hash(702)};
    parent.resultAt = planProof.observedAt+1;
    expect(trialBarrier(s,run,1000)).toBe("restore");
    expect(trialBarrier(s,run,6000)).toBe("restore");
    s.restored = machines.map(target => {
      const e = addRoot(run,target,"restore");
      return proof(run,"restored",target,e.intent.action,e.resultAt!+1).pin;
    });
    run.trial.events = [...run.trial.events,...s.restored.map(pin => {const revision = ++run.revision; return {kind:"restored" as const,pin,revision,at:revision*10};})];
    const missing = run.trial.proofs.find(p => p.kind === "restored" && p.pin.machine === machines[7])!;
    run.trial.proofs = run.trial.proofs.filter(p => p !== missing);
    expect(trialBarrier(s,run,1000)).toBe("restore");
    run.trial.proofs = [...run.trial.proofs,missing];
    expect(trialBarrier(s,run,1000)).toBe("restore");
    run.trial.events = [...run.trial.events,{kind:"revoke-permits",revision:++run.revision,at:run.revision*10}];
    s.permits = [];
    expect(trialBarrier(s,run,1000)).toBe("restored");
    expect(trialBarrier(s,run,6000)).toBe("restored");
  });

  test("foreign actions and all conversion verbs stay outside a trial", () => {
    for (const verb of ["db:distribute","db:repeat","db:preflight","db:apply","db:export","db:proof","db:committed"] as const) {
      const action:Child = {...child,verb};
      expect(() => allowChild(cut,action,[action])).toThrow();
    }
    expect(() => allowChild(cut,{...child,target:id(99)},[{...child,target:id(99)}])).toThrow();
    expect(() => allowChild(cut,child,[child,child])).toThrow();
    const run = baseRun();
    const t = run.targets[0]!;
    const intent = {target:t.target,action:hash(900),step:"install" as const};
    t.history = [{intent,intentAt:1,revision:1,ordinal:0,nonce:id(1100),result:null}];
    run.trial.bindings = [{action:intent.action,parent:runId,worker,generation:7}];
    expect(trialBarrier(state(),run,1000)).toBe("hold");
  });


  test("replay retains the original trial and rejects changed snapshots", () => {
    const run = baseRun(), s = state();
    addPhase(run,"preflight"); addPhase(run,"stage"); addPhase(run,"pause"); permits(run,s);
    const events = JSON.parse(JSON.stringify(run.trial.events));
    expect(replayTrial(cut,events)).toEqual(s);
    expect(() => replayTrial({...cut,mode:"apply"},events)).toThrow();
    expect(() => replayTrial(cut,[...events,{kind:"firstApply",pin:s.permits[0]}] as never)).toThrow();
    expect(trialBarrier({...s,permits:[]},run,1000)).toBe("hold");
  });

  test("a saved plan without an earlier stopped cohort never restores", () => {
    const run = baseRun(), s = state();
    const parent = addRoot(run,machines[0]!,"prepare");
    const planChild:Child = {parent:parent.intent.action,step:"prepare",verb:"db:plan",target:machines[0]!,ordinal:0,inputsSha256:hash(700)};
    const planAction = hash(701), plannedAt = 20;
    run.trial.planned = [planChild];
    const planProof = proof(run,"plan",machines[0]!,planAction,plannedAt+1);
    run.trial.children = [{action:planAction,child:planChild,revision:++run.revision,intentAt:plannedAt,worker,generation:7,result:{kind:"success",at:plannedAt+1,observation:planProof.observation}}];
    s.plan = planProof.pin;
    run.trial.events = [{kind:"plan",pin:s.plan,revision:++run.revision,at:run.revision*10}];
    expect(trialBarrier(s,run,1000)).toBe("hold");
  });


  test("a child grant must name the active saved parent and not repeat an intent", () => {
    const run = baseRun(), s = state();
    addPhase(run,"preflight"); addPhase(run,"stage"); addPhase(run,"pause"); permits(run,s); stopped(run);
    const parent = addRoot(run,machines[0]!,"prepare");
    const next:Child = {...child,parent:parent.intent.action};
    run.trial.planned = [next];
    expect(() => allowTrialChild(s,run,1000,next)).not.toThrow();
    expect(() => allowTrialChild(s,run,1000,{...next,parent:hash(900)})).toThrow();
    run.trial.children = [{action:hash(800),child:next,revision:++run.revision,intentAt:parent.intentAt+10,worker,generation:7,result:null}];
    expect(() => allowTrialChild(s,run,1000,next)).toThrow();
    expect(trialBarrier(s,run,1000)).toBe("recover");
  });

  test("a stop already journaled when a peer is busy holds the fleet", () => {
    const run = baseRun(), s = state();
    addPhase(run,"preflight"); addPhase(run,"stage"); addPhase(run,"pause",true);
    addRoot(run,machines[0]!,"stop",piSessionId(200));
    expect(trialBarrier(s,run,1000)).toBe("hold");
  });

  test("an act receipt cannot stand in for the independent observation", () => {
    const run = baseRun(), s = state();
    addPhase(run,"preflight"); addPhase(run,"stage"); addPhase(run,"pause"); permits(run,s);
    run.trial.proofs[0]!.observation.from.slot = "act";
    expect(trialBarrier(s,run,1000)).toBe("hold");
  });


  test("a real v2 journal reopens as v2 and cannot enter trial", async ({onTestFinished}) => {
    const dir = await mkdtemp(join(tmpdir(),"trial-v2-"));
    onTestFinished(async () => {vi.restoreAllMocks(); await rm(dir,{recursive:true,force:true});});
    vi.spyOn(Date,"now").mockReturnValue(1000);
    const original = baseRun();
    await openRun(dir,original.spec);
    const reloaded = await openRun(dir);
    expect(reloaded.spec.version).toBe(2);
    expect(trialBarrier(state(),reloaded,1000)).toBe("hold");
  });

  test("an interrupted root must settle before scheduling another effect", () => {
    for (const phase of ["preflight","stage","pause"] as const) {
      const run = baseRun(), s = state();
      if (phase !== "preflight") addPhase(run,"preflight");
      if (phase === "pause") addPhase(run,"stage");
      addPhase(run,phase);
      run.targets[0]!.history.at(-1)!.result = null;
      const reopened:TrialRun = JSON.parse(JSON.stringify(run));
      expect(trialBarrier(s,reopened,1000)).toBe("hold");
    }
  });

  test("a blocked journal never issues new stop or prepare work", () => {
    const run = baseRun(), s = state();
    addPhase(run,"preflight"); addPhase(run,"stage"); addPhase(run,"pause"); permits(run,s);
    run.outcome = "blocked";
    expect(trialBarrier(s,run,1000)).toBe("hold");
  });


  test("an interrupted stop is reconciled instead of issuing another stop", () => {
    const run = baseRun(), s = state();
    addPhase(run,"preflight"); addPhase(run,"stage"); addPhase(run,"pause"); permits(run,s);
    const stop = addRoot(run,machines[0]!,"stop",piSessionId(200));
    stop.result = null; delete stop.resultAt;
    const reopened:TrialRun = JSON.parse(JSON.stringify(run));
    expect(trialBarrier(s,reopened,1000)).toBe("hold");
  });

  test("an interrupted restore is reconciled before another restore act", () => {
    const run = baseRun(), s = state();
    addPhase(run,"preflight"); addPhase(run,"stage"); addPhase(run,"pause",true);
    const restore = addRoot(run,machines[0]!,"restore");
    restore.result = null; delete restore.resultAt;
    const reopened:TrialRun = JSON.parse(JSON.stringify(run));
    expect(trialBarrier(s,reopened,1000)).toBe("hold");
  });


  test("an interrupted prepare child enters recovery without authorizing another child", () => {
    const run = baseRun(), s = state();
    addPhase(run,"preflight"); addPhase(run,"stage"); addPhase(run,"pause"); permits(run,s); stopped(run);
    const parent = addRoot(run,machines[0]!,"prepare");
    const pending:Child = {parent:parent.intent.action,step:"prepare",verb:"db:inventory",target:machines[0]!,ordinal:0,inputsSha256:hash(700)};
    const revision=++run.revision;
    run.trial.planned=[pending];
    run.trial.children=[{action:hash(701),child:pending,revision,intentAt:revision*10,worker,generation:7,result:null}];
    expect(trialBarrier(s,run,1000)).toBe("recover");
    expect(() => allowTrialChild(s,run,1000,pending)).toThrow("child-not-authorized");
    expect(trialBarrier(s,run,6000)).toBe("recover");
  });

  test("restoration cannot overlap an unsettled prepare action", () => {
    const run = baseRun(), s = state();
    addPhase(run,"preflight"); addPhase(run,"stage"); addPhase(run,"pause"); permits(run,s); stopped(run);
    const parent = addRoot(run,machines[0]!,"prepare");
    const planChild:Child = {parent:parent.intent.action,step:"prepare",verb:"db:plan",target:machines[0]!,ordinal:0,inputsSha256:hash(700)};
    const planAction = hash(701), childRevision = ++run.revision, plannedAt = childRevision*10;
    const planProof = proof(run,"plan",machines[0]!,planAction,plannedAt+1);
    run.trial.planned = [planChild];
    run.trial.children = [{action:planAction,child:planChild,revision:childRevision,intentAt:plannedAt,worker,generation:7,result:{kind:"success",at:planProof.observedAt,observation:planProof.observation}}];
    s.plan = planProof.pin;
    run.trial.events = [...run.trial.events,{kind:"plan",pin:s.plan,revision:++run.revision,at:run.revision*10}];
    parent.result = {...parent.intent,kind:"success",digest:hash(702)};
    parent.resultAt = planProof.observedAt+30;
    addRoot(run,machines[0]!,"restore");
    expect(trialBarrier(s,run,1000)).toBe("hold");
  });


  test("an unpublished intent can be retried without repeating an effect", () => {
    const run = baseRun(), s = state();
    addPhase(run,"preflight");
    const first = run.targets[0]!.history[0]!;
    first.result = {...first.intent,kind:"unpublished"};
    expect(trialBarrier(s,run,1000)).toBe("preflight");
    addRoot(run,machines[0]!,"preflight");
    expect(trialBarrier(s,run,1000)).toBe("stage");
  });

  test("fresh observations can renew an earlier expired permit", () => {
    const run = baseRun(), s = state();
    addPhase(run,"preflight"); addPhase(run,"stage"); addPhase(run,"pause"); permits(run,s);
    const old = run.trial.proofs;
    run.trial.proofs = old.map(p => ({...p,expiresAt:400}));
    expect(trialBarrier(s,run,1000)).toBe("hold");
    run.trial.proofs = [...run.trial.proofs,...old.map((p,i) => ({...p,revision:++run.revision,observedAt:500+i,expiresAt:1500,observation:{...p.observation,from:{...p.observation.from,slot:`observe-${(900+i).toString(16).padStart(32,"0")}`}}}))];
    expect(trialBarrier(s,run,1000)).toBe("stop");
  });


  test("an input artifact cannot be used as a produced permit", () => {
    const run = baseRun(), s = state();
    addPhase(run,"preflight"); addPhase(run,"stage"); addPhase(run,"pause"); permits(run,s);
    s.permits[0]!.ref.from.slot = "in";
    expect(() => parseTrial(s)).toThrow();
    expect(trialBarrier(s,run,1000)).toBe("hold");
  });

  test("a saved observation is not its own independent readback", () => {
    const run = baseRun(), s = state();
    addPhase(run,"preflight"); addPhase(run,"stage"); addPhase(run,"pause"); permits(run,s);
    const p = run.trial.proofs[0]!;
    p.pin.ref.from.slot = p.observation.from.slot;
    p.observation = structuredClone(p.pin.ref);
    expect(trialBarrier(s,run,1000)).toBe("hold");
  });


  test("a backdated permit recorded after a stop cannot authorize it", () => {
    const run = baseRun(), s = state();
    addPhase(run,"preflight"); addPhase(run,"stage"); addPhase(run,"pause"); permits(run,s);
    const first = addRoot(run,machines[0]!,"stop",piSessionId(200));
    run.revision++;
    run.trial.proofs.find(p => p.kind === "permit" && p.pin.machine === machines[7])!.revision = first.revision+1;
    expect(trialBarrier(s,run,1000)).toBe("hold");
  });


  test("a stop grant covers exactly one recorded owner", () => {
    const run = baseRun(), s = state();
    addPhase(run,"preflight"); addPhase(run,"stage"); addPhase(run,"pause"); permits(run,s);
    expect(() => allowTrialStop(s,run,1000,machines[0]!,piSessionId(200))).not.toThrow();
    expect(() => allowTrialStop(s,run,1000,machines[0]!,piSessionId(201))).toThrow();
    expect(() => allowTrialStop(s,run,1000,id(99),piSessionId(200))).toThrow();
    const first = addRoot(run,machines[0]!,"stop",piSessionId(200));
    expect(() => allowTrialStop(s,run,1000,machines[0]!,piSessionId(200))).toThrow();
    first.result = {...first.intent,kind:"unpublished"};
    expect(() => allowTrialStop(s,run,1000,machines[0]!,piSessionId(200))).not.toThrow();
  });

  test("an unpublished restore can be retried on a busy abort", () => {
    const run = baseRun(), s = state();
    addPhase(run,"preflight"); addPhase(run,"stage"); addPhase(run,"pause",true);
    const first = addRoot(run,machines[0]!,"restore");
    first.result = {...first.intent,kind:"unpublished"};
    expect(trialBarrier(s,run,1000)).toBe("restore");
    addRoot(run,machines[0]!,"restore");
    expect(trialBarrier(s,run,1000)).toBe("restore");
  });


  test("sealed, conversion, installation and readiness roots are rejected on replay", () => {
    for (const phase of ["seal","convert","install","ready"]) {
      const run = baseRun(), t = run.targets[0]!;
      const intent = {target:t.target,action:hash(900),step:phase};
      t.history = [{intent,intentAt:10,revision:1,ordinal:0,nonce:id(1100),result:null} as unknown as Entry];
      run.revision = 1;
      run.trial.bindings = [{action:intent.action,parent:runId,worker,generation:7}];
      expect(trialBarrier(state(),run,1000)).toBe("hold");
    }
  });

  test("worker and generation mismatches cannot grant a stop", () => {
    for (const mismatch of ["worker","generation"] as const) {
      const run = baseRun(), s = state();
      addPhase(run,"preflight"); addPhase(run,"stage"); addPhase(run,"pause"); permits(run,s);
      const binding = run.trial.bindings.at(-1)!;
      if (mismatch === "worker") binding.worker = hash(998);
      else binding.generation = 8;
      expect(trialBarrier(s,run,1000)).toBe("hold");
      expect(() => allowTrialStop(s,run,1000,machines[0]!,piSessionId(200))).toThrow();
    }
  });


  test("future evidence holds the journal even when it is not yet consumed", () => {
    const run = baseRun(), s = state();
    addPhase(run,"preflight"); addPhase(run,"stage"); addPhase(run,"pause"); permits(run,s);
    const pause = run.targets[0]!.history.at(-1)!;
    proof(run,"cold",machines[0]!,pause.intent.action,2000);
    expect(trialBarrier(s,run,1000)).toBe("hold");
  });

});
