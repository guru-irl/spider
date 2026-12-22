import {validHelpers} from './deploy-sync-helpers';
import type { MachineId } from "@spider/db-core/roam/types";
import type { Digest, FleetRun } from "./fleet-record";
import type { trialView } from "./fleet-migration";
import type { Cut, DbVerb, Pin, Ref } from "./deploy-migration";
import { canonicalJson } from "./deploy-wire";
import { isMachineId } from "./machine-id";

export type TrialState = {cut:Cut & {mode:"trial"};firstApply:null;permits:readonly Pin[];plan:Pin|null;restored:readonly Pin[]};
export type Child = {parent:Digest;step:"prepare"|"convert";verb:DbVerb;target:MachineId;ordinal:number;inputsSha256:Digest};
export type TrialBinding = {action:Digest;parent:string;worker:Digest;generation:number|null};
export type TrialProof = {revision:number;kind:"permit"|"cold"|"plan"|"restored";pin:Pin;observation:Ref;observedAt:number;expiresAt:number;worker:Digest;generation:number};
export type TrialChild = {action:Digest;child:Child;revision:number;intentAt:number;worker:Digest;generation:number;result:null|{kind:"success"|"failed"|"unknown"|"unpublished";at:number;observation:Ref|null}};
export type TrialEvent = ({kind:"permit"|"plan"|"restored";pin:Pin}|{kind:"revoke-permits"}) & {revision:number;at:number};
export type TrialJournal = {events:readonly TrialEvent[];version:3;run:string;cut:Cut & {mode:"trial"};workers:Readonly<Record<MachineId,Digest>>;generations:Readonly<Record<MachineId,number>>;bindings:readonly TrialBinding[];proofs:readonly TrialProof[];planned:readonly Child[];children:readonly TrialChild[]};
export type TrialRun = FleetRun & {trial:TrialJournal};
export type TrialBarrier = "preflight"|"stage"|"pause"|"stop"|"prepare"|"recover"|"restore"|"restored"|"hold";

const object = (v:unknown):v is Record<string,unknown> => !!v && typeof v === "object" && !Array.isArray(v);
const shape = (v:unknown,names:readonly string[]):v is Record<string,unknown> => object(v) && Object.keys(v).length === names.length && names.every(k => Object.hasOwn(v,k));
const digest = (v:unknown):v is string => typeof v === "string" && /^[a-f0-9]{64}$/.test(v);
const uint = (v:unknown):v is number => typeof v === "number" && Number.isSafeInteger(v) && v >= 0 && !Object.is(v,-0);
const uuid = (v:unknown):v is string => typeof v === "string" && /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(v);
const slot = (v:unknown):v is string => typeof v === "string" && (v === "in" || v === "act" || /^observe-[a-f0-9]{32}$/.test(v));
const filename = (v:unknown):v is string => typeof v === "string" && /^[a-z0-9-]{1,32}(\.[a-z0-9]{1,8})?$/.test(v);
const equal = (a:unknown,b:unknown) => canonicalJson(a) === canonicalJson(b);

function ref(v:unknown):v is Ref {
  if (!shape(v,["artifact","from"]) || !shape(v.artifact,["name","sha256","bytes"]) || !shape(v.from,["run","action","slot"])) return false;
  return filename(v.artifact.name) && digest(v.artifact.sha256) && uint(v.artifact.bytes) &&
    uuid(v.from.run) && digest(v.from.action) && slot(v.from.slot);
}
function pin(v:unknown,cohort:readonly string[]):v is Pin {
  return shape(v,["machine","ref"]) && isMachineId(v.machine) && cohort.includes(v.machine) && ref(v.ref) && v.ref.from.slot !== "in";
}
function parseCut(value:unknown):Cut & {mode:"trial"} {
  if (!shape(value,["id","mode","attempt","approval","scope","release","old","helper","helperManifestSha256","policy","window","environment"]) ||
    value.id !== "ledger-v15" || value.mode !== "trial" || !isMachineId(value.attempt) ||
    ![value.approval,value.scope,value.release,value.policy,value.helperManifestSha256].every(digest) ||
    !object(value.old) || !validHelpers(value.helper,Object.keys(value.old)) || Object.keys(value.old).length < 1 || Object.keys(value.old).length > 256 ||
    !Object.keys(value.old).every(isMachineId) || !Object.values(value.old).every(digest) ||
    !shape(value.window,["start","end"]) || !uint(value.window.start) || !uint(value.window.end) || value.window.start >= value.window.end ||
    !(value.environment === "isolated" || value.environment === "live")) throw Error("trial-invalid");
  return value as Cut & {mode:"trial"};
}
export function parseTrial(value:unknown):TrialState {
  if (!shape(value,["cut","firstApply","permits","plan","restored"]) || value.firstApply !== null) throw Error("trial-invalid");
  const cut = parseCut(value.cut), cohort = Object.keys(cut.old);
  for (const list of [value.permits,value.restored]) {
    if (!Array.isArray(list) || list.length > cohort.length || !list.every(v => pin(v,cohort)) || new Set(list.map(v => v.machine)).size !== list.length) throw Error("trial-invalid");
  }
  if (!(value.plan === null || pin(value.plan,cohort))) throw Error("trial-invalid");
  return structuredClone(value) as TrialState;
}
export function replayTrial(cut:Cut,events:readonly TrialEvent[]):TrialState {
  const trusted = parseCut(cut), cohort = Object.keys(trusted.old);
  if (!Array.isArray(events) || events.length > 4096) throw Error("trial-invalid");
  let revoked=false;
  let permits:Pin[] = [], plan:Pin|null = null, restored:Pin[] = [], revision = 0, at = 0;
  for (const event of events) {
    if (!object(event) || !uint(event.revision) || event.revision <= revision || !uint(event.at) || event.at < at) throw Error("trial-invalid");
    revision = event.revision; at = event.at;
    if (shape(event,["kind","revision","at"]) && event.kind === "revoke-permits") { if (revoked) throw Error("trial-invalid"); revoked=true; permits = []; continue; }
    if (!shape(event,["kind","pin","revision","at"]) || !pin(event.pin,cohort)) throw Error("trial-invalid");
    const p = event.pin;
    switch (event.kind) {
      case "permit":
        if (revoked || plan || restored.length || permits.some(v => v.machine === p.machine)) throw Error("trial-invalid");
        permits = [...permits,p]; break;
      case "plan":
        if (plan || restored.length || permits.length !== cohort.length) throw Error("trial-invalid");
        plan = p; break;
      case "restored":
        if (restored.some(v => v.machine === p.machine)) throw Error("trial-invalid");
        restored = [...restored,p]; break;
      default: throw Error("trial-invalid");
    }
  }
  return parseTrial({cut:trusted,firstApply:null,permits,plan,restored});
}
const allowed = new Set<DbVerb>(["catalog:retire","db:settle","db:list","db:inventory","db:backup-a","db:sync","db:streams","db:backup-b","db:collect","db:plan"]);
function validChild(v:unknown,cut:Cut):v is Child {
  return shape(v,["parent","step","verb","target","ordinal","inputsSha256"]) && digest(v.parent) && v.step === "prepare" &&
    typeof v.verb === "string" && allowed.has(v.verb as DbVerb) && isMachineId(v.target) && Object.hasOwn(cut.old,v.target) &&
    uint(v.ordinal) && digest(v.inputsSha256);
}
function verifyPlan(cut:Cut,planned:readonly Child[]):Set<string> {
  if (!Array.isArray(planned) || planned.length > 4096) throw Error("child-not-authorized");
  const identities = new Set<string>(), entries = new Set<string>();
  for (const p of planned) {
    if (!validChild(p,cut)) throw Error("child-not-authorized");
    const key = canonicalJson([p.parent,p.target,p.ordinal]);
    if (identities.has(key)) throw Error("child-not-authorized");
    identities.add(key); entries.add(canonicalJson(p));
  }
  return entries;
}
export function allowChild(cut:Cut,child:Child,planned:readonly Child[]):void {
  const trusted = parseCut(cut), entries = verifyPlan(trusted,planned);
  if (!validChild(child,trusted) || !entries.has(canonicalJson(child))) throw Error("child-not-authorized");
}

function parseJournal(value:unknown,cohort:readonly string[]):TrialJournal {
  if (!shape(value,["version","run","cut","workers","generations","bindings","proofs","planned","children","events"]) || value.version !== 3 || !uuid(value.run)) throw Error("trial-invalid");
  const cut = parseCut(value.cut);
  if (!object(value.workers) || !object(value.generations) || !equal(Object.keys(value.workers).sort(),[...cohort].sort()) ||
    !equal(Object.keys(value.generations).sort(),[...cohort].sort()) || !Object.values(value.workers).every(digest) || !Object.values(value.generations).every(uint) ||
    !Array.isArray(value.events) || !Array.isArray(value.bindings) || !Array.isArray(value.proofs) || !Array.isArray(value.planned) || !Array.isArray(value.children) ||
    value.bindings.length > 32768 || value.proofs.length > 1024 || value.planned.length > 4096 || value.children.length > 4096) throw Error("trial-invalid");
  const bindings = new Set<string>();
  for (const b of value.bindings) {
    if (!shape(b,["action","parent","worker","generation"]) || !digest(b.action) || b.parent !== value.run || !digest(b.worker) || !(b.generation === null || uint(b.generation)) || bindings.has(b.action)) throw Error("trial-invalid");
    bindings.add(b.action);
  }
  const proofs = new Set<string>();
  for (const p of value.proofs) {
    if (!shape(p,["revision","kind","pin","observation","observedAt","expiresAt","worker","generation"]) ||
      !(p.kind === "permit" || p.kind === "cold" || p.kind === "plan" || p.kind === "restored") || !pin(p.pin,cohort) || !ref(p.observation) ||
      p.pin.ref.from.run !== value.run || p.observation.from.run !== value.run || p.observation.from.action !== p.pin.ref.from.action ||
      !p.observation.from.slot.startsWith("observe-") || p.pin.ref.from.slot === p.observation.from.slot || !uint(p.observedAt) || !uint(p.expiresAt) || p.expiresAt < p.observedAt ||
      !digest(p.worker) || !uint(p.generation) || !uint(p.revision) || !p.revision) throw Error("trial-invalid");
    const key = canonicalJson([p.kind,p.pin.machine,p.observation.from.action,p.observation.from.slot]);
    if (proofs.has(key)) throw Error("trial-invalid");
    proofs.add(key);
  }
  const entries = verifyPlan(cut,value.planned);
  const seen = new Set<string>();
  for (const c of value.children) {
    if (!shape(c,["action","child","revision","intentAt","worker","generation","result"]) || !digest(c.action) || seen.has(c.action) ||
      !validChild(c.child,cut) || !uint(c.revision) || !uint(c.intentAt) || !digest(c.worker) || !uint(c.generation)) throw Error("trial-invalid");
    if (!entries.has(canonicalJson(c.child))) throw Error("trial-invalid");
    if (!(c.result === null || shape(c.result,["kind","at","observation"]) &&
      (c.result.kind === "success" || c.result.kind === "failed" || c.result.kind === "unknown" || c.result.kind === "unpublished") &&
      uint(c.result.at) && c.result.at >= c.intentAt && (c.result.observation === null || ref(c.result.observation)))) throw Error("trial-invalid");
    seen.add(c.action);
  }
  return value as TrialJournal;
}

type Root = {target:string;action:string;step:string;session?:string;intentAt:number;revision:number;result:null|{kind:string;reason?:string};resultAt?:number};
function observed(j:TrialJournal,p:Pin,kind:TrialProof["kind"],now:number,source:{action:string;target:string;intentAt:number;revision:number},after:number,beforeRevision:number,observation?:Ref):boolean {
  return p.machine === source.target && p.ref.from.action === source.action && j.proofs.some(found => found.kind === kind && equal(found.pin,p) &&
    (!observation || equal(found.observation,observation)) && found.worker === j.workers[p.machine] && found.generation === j.generations[p.machine] &&
    found.revision > source.revision && found.revision < beforeRevision && found.observedAt >= Math.max(source.intentAt,after) && found.observedAt <= now && found.expiresAt >= now);
}

// References come from the authenticated v3 journal projection.
type PolicyRun = FleetRun | ReturnType<typeof trialView>;
export function trialBarrier(state:TrialState,run:PolicyRun,now:number):TrialBarrier {
  try {
    const s = parseTrial(state), cohort = Object.keys(s.cut.old).sort();
    if (!uint(now) || !object(run) || !("trial" in run) || !object(run.spec) || !Array.isArray(run.spec.machines) ||
      !Array.isArray(run.targets) || !uint(run.revision) || !equal([...run.spec.machines].sort(),cohort) || !equal(run.targets.map(t => t.target).sort(),cohort)) return "hold";
    const j = parseJournal(run.trial,cohort);
    if (j.run !== run.spec.run || !equal(j.cut,s.cut) || !equal(replayTrial(j.cut,j.events),s) ||
      j.events.some(e => e.revision > run.revision || e.at > now) || j.proofs.some(p => p.revision > run.revision || p.observedAt > now) ||
      !cohort.includes(run.spec.hub) || run.outcome === "completed") return "hold";
    const roots:Root[] = [], actions = new Set<string>(), revisions = new Set<number>();
    const bindings = new Map(j.bindings.map(b => [b.action,b]));
    for (const t of run.targets) {
      if (!Array.isArray(t.history)) return "hold";
      for (const [ordinal,e] of t.history.entries()) {
        const step:string = e.intent.step;
        if (!["preflight","stage","pause","stop","prepare","restore"].includes(step) || e.intent.target !== t.target || !digest(e.intent.action) ||
          actions.has(e.intent.action) || !uint(e.revision) || !e.revision || e.revision > run.revision || revisions.has(e.revision) ||
          !uint(e.intentAt) || e.ordinal !== ordinal || e.intentAt > now) return "hold";
        const binding = bindings.get(e.intent.action);
        if (!binding || binding.parent !== j.run || binding.worker !== j.workers[t.target] ||
          (step === "preflight" || step === "stage" ? binding.generation !== null && binding.generation !== j.generations[t.target] : binding.generation !== j.generations[t.target])) return "hold";
        if (e.result && (e.result.action !== e.intent.action || e.result.target !== t.target || e.result.step !== step || e.result.session !== e.intent.session ||
          !uint(e.resultAt) || e.resultAt < e.intentAt || e.resultAt > now)) return "hold";
        actions.add(e.intent.action); revisions.add(e.revision);
        roots.push({target:t.target,action:e.intent.action,step,session:e.intent.session,intentAt:e.intentAt,revision:e.revision,result:e.result,resultAt:e.resultAt});
      }
    }
    if (j.bindings.length !== roots.length) return "hold";
    const ordered = [...roots].sort((a,b) => a.revision-b.revision);
    if (ordered.some((e,i) => i > 0 && e.intentAt < ordered[i-1]!.intentAt)) return "hold";
    const group = (step:string,target:string) => roots.filter(e => e.step === step && e.target === target);
    const one = (step:string,target:string) => {
      const entries = group(step,target);
      if (entries.some(e => e.session !== undefined) || entries.slice(0,-1).some((e,i) => e.result?.kind !== "unpublished" || e.resultAt! > entries[i+1]!.intentAt)) throw Error("trial-invalid");
      const last = entries.at(-1);
      return last?.result?.kind === "unpublished" ? undefined : last;
    };
    const pre = cohort.map(m => one("preflight",m)), stage = cohort.map(m => one("stage",m)), pause = cohort.map(m => one("pause",m));
    const success = (entries:(Root|undefined)[]) => entries.every(e => e?.result?.kind === "success");
    const before = (earlier:(Root|undefined)[],later:(Root|undefined)[]) => {
      const next = later.filter((e):e is Root => !!e);
      return !next.length || success(earlier) && next.every(e => earlier.every(p => p!.resultAt! <= e.intentAt));
    };
    if (!before(pre,stage) || !before(stage,pause)) return "hold";
    const stopAttempts = roots.filter(e => e.step === "stop"), stops = stopAttempts.filter(e => e.result?.kind !== "unpublished");
    const prepare = roots.filter(e => e.step === "prepare"), restoreAttempts = roots.filter(e => e.step === "restore");
    const restores = cohort.map(m => one("restore",m)).filter((e):e is Root => !!e);
    if (prepare.length > 1 || prepare.some(e => e.target !== run.spec.hub || e.session !== undefined || e.result?.kind === "unpublished") || restoreAttempts.some(e => e.session !== undefined)) return "hold";
    for (const key of new Set(stopAttempts.map(e => `${e.target}:${e.session}`))) {
      const attempts = stopAttempts.filter(e => `${e.target}:${e.session}` === key);
      if (attempts.slice(0,-1).some((e,i) => e.result?.kind !== "unpublished" || e.resultAt! > attempts[i+1]!.intentAt)) return "hold";
    }
    const busyPause = (e:Root|undefined) => (e?.result?.kind === "failed" || e?.result?.kind === "hold") && e.result.reason === "busy";
    const busy = pause.some(busyPause);
    if (busy && (stopAttempts.length || prepare.length || j.children.length || s.plan)) return "hold";
    if (roots.some(e => e.result && e.result.kind !== "success" && e.result.kind !== "unpublished" && !(e.step === "pause" && busyPause(e)))) return "hold";
    if (roots.some(e => !e.result && e.step !== "prepare" && e.step !== "restore")) return "hold";
    if (stopAttempts.length && !success(pause)) return "hold";
    const plannedParent = prepare[0];
    const childActions = new Set<string>(), childUnits = new Set<string>();
    for (const c of j.children) {
      const key = canonicalJson([c.child.parent,c.child.target,c.child.ordinal]);
      if (!plannedParent || c.child.parent !== plannedParent.action || c.intentAt < plannedParent.intentAt || c.revision <= plannedParent.revision ||
        c.revision > run.revision || revisions.has(c.revision) || actions.has(c.action) || childActions.has(c.action) || childUnits.has(key) ||
        c.worker !== j.workers[c.child.target] || c.generation !== j.generations[c.child.target] || c.intentAt > now || c.result && c.result.at > now) return "hold";
      childActions.add(c.action); childUnits.add(key); revisions.add(c.revision);
    }
    const timeline = [...roots.map(e => ({revision:e.revision,at:e.intentAt})),...j.children.map(c => ({revision:c.revision,at:c.intentAt})),
      ...j.proofs.map(p => ({revision:p.revision,at:p.observedAt})),...j.events.map(e => ({revision:e.revision,at:e.at}))].sort((a,b) => a.revision-b.revision);
    if (timeline.some((e,i) => i > 0 && (e.revision === timeline[i-1]!.revision || e.at < timeline[i-1]!.at))) return "hold";
    if (j.planned.some(c => !plannedParent || c.parent !== plannedParent.action)) return "hold";
    if (plannedParent?.result?.kind === "success" && j.children.some(c => c.intentAt > plannedParent.resultAt! || !c.result || c.result.at > plannedParent.resultAt!)) return "hold";
    const planChildren = j.children.filter(c => c.child.verb === "db:plan");
    if (planChildren.length > 1) return "hold";
    const planChild = planChildren[0];
    if (planChild?.result?.kind === "success" && j.children.some(c => c !== planChild && c.intentAt >= planChild.result!.at)) return "hold";
    if (s.plan) {
      const event = j.events.find(e => e.kind === "plan" && equal(e.pin,s.plan));
      if (!event || !planChild || planChild.result?.kind !== "success" || !planChild.result.observation ||
        !observed(j,s.plan,"plan",event.at,{action:planChild.action,target:planChild.child.target,intentAt:planChild.intentAt,revision:planChild.revision},planChild.intentAt,event.revision+1,planChild.result.observation) ||
        j.children.some(c => !c.result || c.result.kind !== "success")) return "hold";
    } else if (planChild?.result) return "hold";
    if (restores.length && !busy && !s.plan && now <= s.cut.window.end) return "hold";
    if (!Array.isArray(run.spec.homes)) return "hold";
    const expected = run.spec.homes.map(h => `${h.machine}:${h.sessionId}`);
    if (new Set(expected).size !== expected.length || run.spec.homes.some(h => !cohort.includes(h.machine))) return "hold";
    const actual = stops.map(e => `${e.target}:${e.session}`);
    if (new Set(actual).size !== actual.length || actual.some(key => !expected.includes(key))) return "hold";
    const allStopped = expected.every(key => actual.includes(key)) && stops.every(e => e.result?.kind === "success");
    const permitValid = (at:number,beforeRevision:number) => {
      const permits = replayTrial(j.cut,j.events.filter(e => e.revision < beforeRevision)).permits;
      return cohort.every((m,i) => {
        const p = permits.find(p => p.machine === m), source = pause[i];
        return !!p && !!source && observed(j,p,"permit",at,source,source.resultAt!,beforeRevision);
      });
    };
    if (stopAttempts.some(e => !permitValid(e.intentAt,e.revision))) return "hold";
    const coldAt = (at:number,beforeRevision:number) => cohort.every((machine,i) => {
      const local = stops.filter(e => e.target === machine), source = local.at(-1) ?? pause[i];
      const after = Math.max(...local.map(e => e.resultAt!),pause[i]?.resultAt ?? Infinity);
      return !!source && j.proofs.some(p => p.kind === "cold" && p.pin.machine === machine && observed(j,p.pin,"cold",at,source,after,beforeRevision));
    });
    if (prepare.length && (!success(pre) || !success(stage) || !success(pause) || !allStopped || !coldAt(prepare[0]!.intentAt,prepare[0]!.revision))) return "hold";
    if (s.plan && (!prepare.length || prepare[0]!.result?.kind !== "success" || !coldAt(planChild!.intentAt,planChild!.revision))) return "hold";
    if (prepare[0]?.result && prepare[0].result.kind === "success" && !s.plan) return "hold";
    if (j.children.some(c => !c.result)) {
      if (!plannedParent || plannedParent.result || s.plan || restoreAttempts.length || busy ||
          j.children.some(c => c.result && c.result.kind !== "success")) return "hold";
      return "recover";
    }
    const restoring = busy || !!s.plan || now > s.cut.window.end && pause.some(Boolean);
    if (restoring) {
      if (restores.some(e => !e.result)) return "hold";
      const began = s.plan ? Math.max(planChild!.result!.at,prepare[0]!.resultAt!) : busy ? Math.max(...pause.filter((e):e is Root => !!e && busyPause(e)).map(e => e.resultAt!)) : s.cut.window.end;
      if (restores.some(e => e.intentAt < began)) return "hold";
      const changed=cohort.filter((_,i)=>pause[i]?.result?.kind==="success");
      if (restoreAttempts.some(e=>!changed.includes(e.target)) || s.restored.some(p=>!changed.includes(p.machine))) return "hold";
      const complete = changed.every(machine => {
        const p = s.restored.find(p => p.machine === machine), root = one("restore",machine);
        const event = j.events.find(e => e.kind === "restored" && p && equal(e.pin,p));
        return !!p && !!root && !!event && root.result?.kind === "success" && root.resultAt! <= event.at && observed(j,p,"restored",event.at,root,root.intentAt,event.revision+1);
      });
      return complete && s.permits.length === 0 ? "restored" : "restore";
    }
    if (run.outcome !== "active" || now < s.cut.window.start || now > s.cut.window.end || restores.length || s.restored.length) return "hold";
    if (!success(pre)) return roots.some(e => e.step !== "preflight") ? "hold" : "preflight";
    if (!success(stage)) return roots.some(e => !["preflight","stage"].includes(e.step)) ? "hold" : "stage";
    if (!success(pause)) return stops.length || prepare.length ? "hold" : "pause";
    if (!allStopped) return !prepare.length && !j.children.length && permitValid(now,run.revision+1) ? "stop" : "hold";
    if (!coldAt(now,run.revision+1) || (!stops.length && !permitValid(now,run.revision+1)) || j.children.some(c => !c.result || c.result.kind !== "success")) return "hold";
    return "prepare";
  } catch {return "hold";}
}

export function allowTrialChild(state:TrialState,run:PolicyRun,now:number,child:Child):void {
  if (trialBarrier(state,run,now) !== "prepare" || !("trial" in run)) throw Error("child-not-authorized");
  const j = parseJournal(run.trial,Object.keys(state.cut.old));
  allowChild(state.cut,child,j.planned);
  const parent = run.targets.find(t => t.target === run.spec.hub)?.history.find(e => e.intent.action === child.parent);
  if (!parent || String(parent.intent.step) !== "prepare" || parent.result !== null ||
    j.children.some(c => c.child.parent === child.parent && c.child.target === child.target && c.child.ordinal === child.ordinal)) throw Error("child-not-authorized");
}

export function allowTrialStop(state:TrialState,run:PolicyRun,now:number,target:MachineId,session:string):void {
  if (trialBarrier(state,run,now) !== "stop" || !run.spec.homes.some(h => h.machine === target && h.sessionId === session)) throw Error("stop-not-authorized");
  const t = run.targets.find(row => row.target === target);
  if (!t || t.history.some(e => e.intent.step === "stop" && e.intent.session === session && e.result?.kind !== "unpublished")) throw Error("stop-not-authorized");
}
