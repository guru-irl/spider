import { createHash } from "node:crypto";
import type { MachineId } from "@spider/db-core/roam/types";
import type { SettleContext } from "./deploy-context-types";
import type { RestarterCheck } from "./deploy-inhibit";
import type { CensusResult } from "./deploy-roster";
import type { DeployRoute } from "./deploy-route-types";
import { canonicalJson } from "./deploy-wire";
import type { Digest, FleetRun } from "./fleet-record";
import { applyRestoreSettled, changedTrialSites, requireApplyUnlatched, trialRestoreTargets, trialSettled, migrationJournal, type ChildRequest, type ChildVerb, type MigrationEvent, type MigrationJournal, type MigrationState, type Pin, type MigrationSpec, type MigrationPorts } from "./fleet-migration";
import { requireSettledStops } from './deploy-recovery-roster';

type Site = {ctx:SettleContext;route:DeployRoute|null};
type Cold = {census:CensusResult;restarters:RestarterCheck};
type DriverChild = ChildRequest;
type Saved = MigrationState["children"][number];
type Proof = Extract<MigrationEvent,{kind:"proof"}>;
type Result = Extract<MigrationEvent,{kind:"result"}>;

export type ChildState = import('./deploy-child-state').ChildState;
export class ChildPending extends Error {
  constructor(readonly action:string,readonly deadline:number) {super('child-pending');}
}
export async function observeChild(action:Digest,observe:(()=>Promise<ChildState|Result>)|undefined,now:number,deadline:number):Promise<Result|null> {
  if (!observe) throw Error('child-port-unavailable');
  const state=await observe();
  check(state && (state.kind!=='result' || state.action===action));
  if (state.kind==='done' || state.kind==='failed') {
    if (!state.result || state.kind==='failed' && state.reason!=='explicit-failure') throw Error(`child-${state.kind==='failed'?state.reason:'invalid'}`);
    check(state.result.action===action && state.result.outcome===(state.kind==='done'?'success':'failed'));
    return state.result;
  }
  if (state.kind==='result' && (state.outcome==='success'||state.outcome==='failed')) return state;
  const kind=state.kind==='result'?(state.outcome==='unpublished'?'unpublished':'pending'):state.kind;
  if (now>=deadline) throw Error(`child-${kind}-timeout`);
  return null;
}
const childWindow=120000;
async function terminalChild(effects:DriverEffects,state:MigrationState,c:Saved,route:DeployRoute|null,ctx:SettleContext) {
  if (!effects.settle || !(route??ctx.local)?.readReceipt) throw Error('child-port-unavailable');
  if (state.spec.cut.mode!=='trial') return effects.settle(c,route,ctx);
  const deadline=Math.min(c.intentAt+childWindow,state.spec.cut.window.end);
  const result=await observeChild(c.action,()=>effects.settle(c,route,ctx),Date.now(),deadline);
  if (!result) throw new ChildPending(c.action,deadline);
  return result;
}

// Physical operations are supplied by the authenticated site and transport bindings.
// Restore reconciles the saved roots, returning independent proofs only for missing sites.
export type DriverEffects = {
  check(run:FleetRun,parent:Digest):Promise<void>;
  read(pin:Pin):Promise<Buffer>;
  revoke(state:MigrationState):Promise<void>;
  restore(state:MigrationState,plan:Pin|null,parent:Digest):Promise<readonly Proof[]>;
  plan(state:MigrationState,plan:Pin):Promise<Proof>;
  copy(source:Pin,to:MachineId,parent:Digest):Promise<Pin>;
  inputs(parent:Digest,target:MachineId,verb:ChildVerb,bytes:Buffer):Promise<Pin>;
  cold(parent:Digest,site:Site,nonce:string):Promise<{cold:Cold;proof:Proof}>;
  observe(parent:Digest,source:Pin,nonce:string,site:Site,delivery?:import('./deploy-ledger-delivery').DeliveryProof):Promise<Pin>;
  dispatch(child:Saved,site:Site):Promise<void>;
  settle(child:Saved,route:DeployRoute|null,ctx:SettleContext):Promise<Result>;
};
export type DriverJournal = Pick<MigrationJournal,"retirement"|"fleet"|"progress"|"stopped"|"trial"|"begin"|"finish"|"close"|"firstApply"|"pending"|"producers"> &
  Pick<DriverEffects,"check"|"read"|"copy"|"inputs"|"observe"> & {
    recoverTrial?(run:FleetRun,sites:ReadonlyMap<MachineId,Site>):Promise<'trial-restored'>;
    recoverApply?(run:FleetRun,sites:ReadonlyMap<MachineId,Site>):Promise<'apply-restored'>;
    canRecoverApply?(run:FleetRun):Promise<boolean>;
    stopProofs?(run:FleetRun):Promise<boolean>;
    cold(parent:Digest,site:Site,nonce:string):Promise<Cold & {writers:Pin["ref"]}>;
    restore(run:FleetRun,plan:Pin,parent:Digest):Promise<readonly Pin[]>;
    intent:MigrationJournal['intent'];
    dispatch(child:DriverChild,action:Digest,site:Site):Promise<void>;
    settle(child:DriverChild,action:Digest,route:DeployRoute|null,ctx:SettleContext):Promise<Pin>;
  };

export function bindMigrationJournal(directory:string,approved:MigrationSpec,ports:MigrationPorts,effects:DriverEffects):DriverJournal {
  return driverJournal(migrationJournal(directory,approved,ports),effects);
}

function check(ok:unknown):asserts ok { if (!ok) throw Error("evidence-conflict"); }
const same = (a:unknown,b:unknown) => canonicalJson(a)===canonicalJson(b);
const slot = (nonce:string) => `observe-${nonce.replaceAll("-","")}`;

export function driverJournal(record:MigrationJournal,effects:DriverEffects):DriverJournal {
  // A dispatch right exists only in the invocation that durably added the intent.
  const fresh = new Set<Digest>();
  // A hook can ask for the same document before it replays an already consumed grant.
  // Only expose an actual recorded binding; never publish another reservation on that path.
  const selected = new Map<string,{verb:ChildVerb;pin:Pin}>();
  const key = (parent:Digest,target:MachineId) => `${parent}:${target}`;
  const pending = (parent:Digest,target:MachineId) => record.pending(parent,target) ?? selected.get(key(parent,target)) ?? null;
  async function saved(child:DriverChild,action:Digest) {
    const expected = child, state = await record.read();
    const c = state.children.find(c=>c.action===action);
    check(c && c.parent===expected.parent && c.step===expected.step && c.verb===expected.verb && c.sample===expected.sample &&
      c.target===expected.target && c.inputsSha256===expected.inputsSha256 && same(c.input,expected.input));
    return {state,c};
  }
  async function recover(run:FleetRun,sites:ReadonlyMap<MachineId,Site>,mode:'trial'|'apply') {
    let state=await record.read();
    const outcome=mode==='trial'?'trial-restored':'apply-restored';
    check(state.specSha256===run.specSha256 && state.spec.cut.mode===mode);
    if (state.outcome===outcome) return outcome;
    if (mode==='apply') requireApplyUnlatched(state);
    else check(!state.firstApply && !state.progress.plan);
    try {requireSettledStops(state);}
    catch(error){
      if(!state.events.some(e=>e.kind==='revoke-permits'))state=await record.revoke(state);
      await effects.revoke(state);
      throw error;
    }
    const targets=changedTrialSites(state);
    check(trialRestoreTargets(state).length>0);
    for(const child of state.children) {
      if (child.result) continue;
      try {
        const member=sites.get(child.target);check(member);
        const result=await terminalChild(effects,state,child,member.route,member.ctx);
        if (result.outcome==='unknown' || result.outcome==='unpublished') throw Error('recovery-child-unsettled');
        state=await record.append(state.revision,result);
      } catch(error) {
        if(error instanceof ChildPending)throw error;
        if(!state.events.some(e=>e.kind==='revoke-permits'))state=await record.revoke(state);
        await effects.revoke(state);
        throw error;
      }
    }
    if(mode==='apply' && (state.pendingInputs.length || state.planned.length!==state.children.length)){
      if(!state.events.some(e=>e.kind==='revoke-permits'))state=await record.revoke(state);
      const reservation=state.planned.length===state.children.length+1?state.planned.at(-1)?.action??null:null;
      state=await record.append(state.revision,{kind:'discard-prewrite',reservation,inputs:state.pendingInputs});
    }
    if (!(mode==='trial'?trialSettled(state):applyRestoreSettled(state))) {
      if(!state.events.some(e=>e.kind==='revoke-permits'))state=await record.revoke(state);
      await effects.revoke(state);
      throw Error('recovery-writer-unsettled');
    }
    if (!state.events.some(e=>e.kind==='revoke-permits')) state=await record.revoke(state);
    if (!state.roots.some(r=>r.intent.step==='restore')) await effects.revoke(state);
    if (!targets.length) {
      await record.close(state,outcome);
      check((await record.read()).outcome===outcome);
      return outcome;
    }
    const parentSite=targets.includes(state.spec.hub)?state.spec.hub:targets[0];
    const parent=await record.begin(state,'restore',parentSite);
    for (const m of targets) await record.begin(state,'restore',m);
    state=await record.read();
    const remaining=state.roots.filter(r=>r.intent.step==='restore' && !r.result);
    if (remaining.some(r=>!state.proofs.some(p=>p.kind==='restored' && p.pin.ref.from.action===r.intent.action))) {
      for(const proof of await effects.restore(state,state.progress.plan,parent)) {
        check(proof.role==='restored' && targets.includes(proof.pin.machine));
        state=await record.append(state.revision,proof);
      }
    }
    for (const root of remaining) {
      const proof=state.proofs.findLast(p=>p.kind==='restored' && p.pin.ref.from.action===root.intent.action);
      check(proof);await record.finish(root.intent.action,'restore',proof.pin);
    }
    state=await record.read();check(state.progress.restored);
    await record.close(state,outcome);
    check((await record.read()).outcome===outcome);
    return outcome;
  }
  return {
    retirement:record.retirement,fleet:record.fleet,progress:record.progress,stopped:record.stopped,trial:record.trial,close:record.close,firstApply:record.firstApply,
    pending,producers:record.producers,
    check:(run,parent)=>effects.check(run,parent),read:pin=>effects.read(pin),
    async begin(run,phase) {
      if (phase==="restore") {
        const state = await record.read();
        check(state.spec.cut.mode==="trial" && state.progress.plan && state.specSha256===run.specSha256);
        if (!state.events.some(e=>e.kind==="revoke-permits")) {
          await effects.revoke(state);
          await record.append(state.revision,{kind:"revoke-permits"});
        }
      }
      return record.begin(run,phase);
    },
    async finish(parent,phase,plan) {
      const state = await record.read();
      if (phase==="restore") {
        check(state.progress.restored && state.roots.some(r=>r.intent.step==="restore" && r.intent.action===parent && r.intent.target===state.spec.hub));
        return;
      }
      if (phase==="prepare" && plan && !state.proofs.some(p=>p.kind==="plan" && same(p.pin,plan))) {
        const proof = await effects.plan(state,plan);
        check(proof.role==="plan" && same(proof.pin,plan));
        await record.append(state.revision,proof);
      }
      await record.finish(parent,phase,plan);
    },
    async recoverTrial(run,sites) {return await recover(run,sites,'trial') as 'trial-restored';},
    async recoverApply(run,sites) {return await recover(run,sites,'apply') as 'apply-restored';},
    async canRecoverApply(run) {
      const state=await record.read();
      check(state.specSha256===run.specSha256 && state.revision>=run.revision);
      try {requireApplyUnlatched(state);return true;} catch {return false;}
    },
    async restore(run,plan,parent) {
      let state = await record.read();
      check(state.specSha256===run.specSha256 && same(plan,state.progress.plan) && state.spec.cut.mode==="trial" &&
        state.roots.some(r=>r.intent.action===parent && r.intent.step==="restore" && r.intent.target===state.spec.hub));
      for (const m of state.spec.machines) await record.begin(run,"restore",m);
      state=await record.read();
      const missing = state.roots.filter(r=>r.intent.step==="restore" && !r.result);
      const needsProof = missing.some(r=>!state.proofs.some(p=>p.kind==="restored" && p.pin.ref.from.action===r.intent.action));
      if (needsProof) {
        for (const proof of await effects.restore(state,plan,parent)) {
          check(proof.role==="restored");
          state=await record.append(state.revision,proof);
        }
      }
      for (const root of missing) {
        const proof = state.proofs.findLast(p=>p.kind==="restored" && p.pin.ref.from.action===root.intent.action);
        check(proof);
        await record.finish(root.intent.action,"restore",proof.pin);
      }
      state=await record.read();
      check(state.progress.restored);
      return state.events.flatMap(e=>e.kind==="restored"?[e.pin]:[]);
    },
    async inputs(parent,target,verb,bytes) {
      const state = await record.read(), digest = createHash("sha256").update(bytes).digest("hex");
      const prior = pending(parent,target);
      check(!prior || prior.verb===verb);
      const saved = state.children.find(c=>c.parent===parent && c.target===target && c.verb===verb && c.document && c.inputsSha256===digest);
      if (!prior && saved?.document) {
        check(saved.document.ref.artifact.bytes===bytes.length);
        selected.set(key(parent,target),{verb,pin:saved.document});
        return saved.document;
      }
      const pin = prior?.pin ?? await effects.inputs(parent,target,verb,bytes);
      check(pin.machine===target && pin.ref.artifact.sha256===digest && pin.ref.artifact.bytes===bytes.length);
      if (!prior) await record.append(state.revision,{kind:"inputs",parent,verb,pin});
      return pin;
    },
    async copy(source,to,parent) {
      const state = await record.read();
      const saved = state.transfers.find(t=>t.parent===parent && t.pin.machine===to && same(t.source,source));
      if (saved) return saved.pin;
      check(state.producers.some(p=>same(p,source)) && state.spec.machines.includes(to));
      const pin = await effects.copy(source,to,parent);
      check(pin.machine===to);
      await record.append(state.revision,{kind:"transfer",parent,source,pin});
      return pin;
    },
    async observe(parent,source,nonce,site,delivery) {
      const state = await record.read();
      const pin = await effects.observe(parent,source,nonce,site,delivery);
      check(pin.ref.from.slot===slot(nonce));
      await record.append(state.revision,{kind:"observation",parent,source,pin});
      return pin;
    },
    async cold(parent,site,nonce) {
      const state = await record.read();
      const {cold,proof} = await effects.cold(parent,site,nonce);
      check(proof.role==="cold" && proof.pin.machine===site.ctx.site.machine && proof.observation.from.slot===slot(nonce) &&
        same((proof.writers??proof.observation).artifact,cold.census.writers));
      await record.append(state.revision,proof);
      return {...cold,writers:proof.writers??proof.observation};
    },
    async intent(child,latch) {
      const id = key(child.parent,child.target), prior = selected.get(id);
      if (prior) {
        check(prior.verb===child.verb && prior.pin.ref.artifact.sha256===child.inputsSha256);
        // A retry reuses its reservation. A new sample consumes a new input
        // event even if its authenticated document is byte-for-byte identical.
        const state=await record.read();
        const retry=state.planned.some(r=>r.parent===child.parent && r.target===child.target &&
          r.step===child.step && r.verb===child.verb && r.sample===child.sample);
        if (!retry && !record.pending(child.parent,child.target)) {
          await record.append(state.revision,{kind:"inputs",parent:child.parent,verb:child.verb,pin:prior.pin});
        }
      }
      const grant = await record.intent(child,latch);
      selected.delete(id);
      if (grant.fresh) fresh.add(grant.action);
      return grant;
    },
    async dispatch(child,action,site) {
      check(fresh.delete(action));
      const {state,c} = await saved(child,action);
      check(state.outcome==="active" && !c.result && site.ctx.site.machine===c.target);
      await effects.dispatch(c,site);
    },
    async settle(child,action,route,ctx) {
      fresh.delete(action);
      const {state,c} = await saved(child,action);
      check(ctx.site.machine===c.target);
      const result = c.result ?? await terminalChild(effects,state,c,route,ctx);
      check(result.action===action);
      if (state.spec.cut.mode==='trial' && result.outcome==='unknown') throw Error('trial-child-unsettled');
      if (!c.result) await record.append(state.revision,result);
      check(result.outcome==="success");
      return result.pin;
    },
  };
}
